import { describe, expect, it, vi } from 'vitest';
import { JobLeaseRegistry } from '../src/runtime/jobLeaseRegistry';
import { executeJobCommandWithRetry } from '../src/runtime/retry';
import {
  installSendTracking,
  markPreSend,
  setSendGuard,
  trackSend,
  wasPreSendError,
} from '../src/runtime/sendTracking';

/**
 * Issue #1096 (deferred from the review of PR #1088).
 * 1. endActivation rescanned every pending invalidation on each activation settle, for any
 *    job type. Only the keys the settling attempt was holding are revisited now.
 * 2. A job command cancelled before its retry reached the transport raised the sticky
 *    per-type `lost` fence although nothing was sent.
 */

describe('pending invalidations are revisited only by the attempt that holds them', () => {
  it('unrelated activations do not rescan the pending set; the holder retires it', () => {
    const reg = new JobLeaseRegistry({ now: () => 0 });
    const holder = reg.beginActivation('a');
    const keys = Array.from({ length: 50 }, (_, i) => String(i + 1));
    for (const k of keys) reg.endUpdate(reg.beginUpdate(k), 'ok');
    expect(reg.stats().pending).toBe(keys.length);

    const tryRetire = vi.spyOn(reg as any, '_tryRetire');
    for (let i = 0; i < 20; i++) reg.endActivation(reg.beginActivation('b'), 'ok');
    expect(tryRetire).not.toHaveBeenCalled();
    expect(reg.stats().pending).toBe(keys.length);

    reg.endActivation(holder, 'ok');
    expect(tryRetire).toHaveBeenCalledTimes(keys.length);
    expect(reg.stats().pending).toBe(0);
  });

  it('a key held by an older attempt waits for every earlier outstanding attempt', () => {
    const reg = new JobLeaseRegistry({ now: () => 0 });
    const first = reg.beginActivation('a');
    const second = reg.beginActivation('b');
    reg.endUpdate(reg.beginUpdate('1'), 'ok');
    reg.endActivation(first, 'ok');
    expect(reg.stats().pending).toBe(1);
    reg.endActivation(second, 'ok');
    expect(reg.stats().pending).toBe(0);
  });
});

function abortError(preSend: boolean) {
  const err: any = new Error('The operation was aborted');
  err.name = 'AbortError';
  if (preSend) markPreSend(err);
  return err;
}

async function cancelledRetry(opId: string, preSend: boolean) {
  const reg = new JobLeaseRegistry({ now: () => 0, schedule: () => () => {} });
  const ctrl = new AbortController();
  const op = vi.fn(async () => {
    ctrl.abort();
    throw abortError(preSend);
  });
  await expect(
    executeJobCommandWithRetry(
      op,
      {
        opId,
        body: { jobKey: '1' },
        signal: ctrl.signal,
        settings: { unfencedFailAndError: 'within-lease', leaseMarginMs: 0 },
        lease: {
          tracked: false,
          fenced: () => false,
          mayRetryUnfenced: () => false,
          armSendGate: (cutoff) => reg.armSendGate('1', 'a', cutoff),
        },
        priorAttempt: Object.assign(new Error('not applied'), { status: 503 }),
      },
      { maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 0 } as any
    )
  ).rejects.toBeDefined();
  expect(op).toHaveBeenCalledTimes(1);
  return reg;
}

describe('a cancellation that sent nothing does not raise the lost fence', () => {
  for (const opId of ['failJob', 'throwJobError']) {
    it(`${opId}: cancelled before send releases the gate without fencing the type`, async () => {
      const reg = await cancelledRetry(opId, true);
      expect(reg.stats().lostTypes).toEqual([]);
      expect(reg.sendGateWait('a')).toBeUndefined();
    });

    it(`${opId}: cancelled after send still raises the lost fence`, async () => {
      const reg = await cancelledRetry(opId, false);
      expect(reg.stats().lostTypes).toEqual(['a']);
      expect(reg.sendGateWait('a')).toBeUndefined();
    });
  }
});

describe('the tracked fetch marks every rejection it raises before transport as pre-send', () => {
  function trackedClient() {
    let reqInterceptor: any;
    installSendTracking({ interceptors: { request: { use: (f: any) => (reqInterceptor = f) } } });
    return (request: object, signal: AbortSignal) => reqInterceptor(request, { signal });
  }

  it('a retry cancelled before reaching the transport (e.g. during an async interceptor)', async () => {
    const register = trackedClient();
    const ctrl = new AbortController();
    const transport = vi.fn(async () => {
      throw Object.assign(new Error('Service Unavailable'), { status: 503 });
    });
    const fetch = trackSend(transport as any);
    const first = register({}, ctrl.signal);
    await expect(fetch(first as any)).rejects.toBeDefined();
    ctrl.abort();
    const retry = register({}, ctrl.signal);
    const err = await fetch(retry as any).catch((e) => e);
    expect(err.name).toBe('AbortError');
    expect(transport).toHaveBeenCalledTimes(1);
    expect(wasPreSendError(err)).toBe(true);
  });

  it('a send-guard rejection', async () => {
    const register = trackedClient();
    const ctrl = new AbortController();
    const guardErr = new Error('cutoff');
    setSendGuard(ctrl.signal, () => guardErr);
    const transport = vi.fn();
    const err = await trackSend(transport as any)(register({}, ctrl.signal) as any).catch((e) => e);
    expect(err).toBe(guardErr);
    expect(transport).not.toHaveBeenCalled();
    expect(wasPreSendError(err)).toBe(true);
  });
});
