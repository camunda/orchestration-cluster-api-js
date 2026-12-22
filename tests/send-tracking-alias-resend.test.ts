import { describe, expect, it } from 'vitest';
import {
  aliasRequest,
  installSendTracking,
  markResend,
  setSendGuard,
  wasPreSendError,
} from '../src/runtime/sendTracking';
import { TransportPool } from '../src/runtime/transportPool';

/** #1071: a clone of a 401 resend (withUserAgent's copy) keeps its resend marker. */

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function bindSignal(req: Request, signal: AbortSignal) {
  let use: any;
  installSendTracking({ interceptors: { request: { use: (fn: any) => (use = fn) } } });
  use(req, { signal });
}

describe('aliasRequest copies the resend marker', () => {
  it('the guard sees resend=true on an aliased copy', async () => {
    const seen: boolean[] = [];
    const ac = new AbortController();
    setSendGuard(ac.signal, (resend) => {
      seen.push(!!resend);
      return undefined;
    });
    const pool = new TransportPool({ cap: 1, overflow: 'block', maxWaitMs: 10_000 });
    let release!: () => void;
    const f = pool.wrapFetch(
      (input: any) =>
        input.url.endsWith('/hold')
          ? new Promise<Response>((r) => (release = () => r(new Response(null, { status: 204 }))))
          : Promise.resolve(new Response(null, { status: 204 })),
      { yieldBeforeReuse: false }
    );
    const hold = f(new Request('http://example.com/hold'));
    await tick(5);
    const resend = new Request('http://example.com/a');
    bindSignal(resend, ac.signal);
    markResend(resend);
    const copy = new Request(resend);
    aliasRequest(resend, copy);
    const queued = f(copy as any);
    await tick(5);
    release();
    await hold;
    await queued;
    expect(seen).toEqual([true]);
  });

  it('a lease that expires while a 401 resend waits for admission stops the copy', async () => {
    let leaseExpired = false;
    const ac = new AbortController();
    const leaseErr = new Error('lease expired');
    // Mirrors the job-command guard: a first attempt may proceed; a resend past the cutoff may not.
    setSendGuard(ac.signal, (resend) => (resend && leaseExpired ? leaseErr : undefined));
    const pool = new TransportPool({ cap: 1, overflow: 'block', maxWaitMs: 10_000 });
    let release!: () => void;
    let sentCopy = false;
    const f = pool.wrapFetch(
      (input: any) => {
        if (input.url.endsWith('/hold'))
          return new Promise<Response>(
            (r) => (release = () => r(new Response(null, { status: 204 })))
          );
        sentCopy = true;
        return Promise.resolve(new Response(null, { status: 204 }));
      },
      { yieldBeforeReuse: false }
    );
    const hold = f(new Request('http://example.com/hold'));
    await tick(5);
    const resend = new Request('http://example.com/complete');
    bindSignal(resend, ac.signal);
    markResend(resend);
    const copy = new Request(resend);
    aliasRequest(resend, copy);
    const queued = f(copy as any).then(
      () => undefined,
      (e) => e
    );
    await tick(5);
    leaseExpired = true;
    release();
    await hold;
    const err = await queued;
    expect(sentCopy).toBe(false);
    expect(err).toBeInstanceOf(Error);
    expect(wasPreSendError(err)).toBe(true);
  });
});

describe('a 401 resend rejected before dispatch is provably unsent', () => {
  async function run(earlierUncertain: boolean) {
    const { trackSend, isProvablyUnsent, markAnswered } = await import(
      '../src/runtime/sendTracking'
    );
    const { withUnauthorizedRetry, markSdkAuthorized } = await import(
      '../src/runtime/unauthorizedRetry'
    );
    let reqUse: any;
    let errUse: any;
    installSendTracking({
      interceptors: {
        request: { use: (fn: any) => (reqUse = fn) },
        error: { use: (fn: any) => (errUse = fn) },
      },
    });
    const ac = new AbortController();
    const leaseErr = new Error('lease expired');
    setSendGuard(ac.signal, (resend) => (resend ? leaseErr : undefined));
    const pool = new TransportPool({ cap: 1, overflow: 'block', maxWaitMs: 10_000 });
    let calls = 0;
    const inner = pool.wrapFetch(async () => {
      calls++;
      return new Response('{}', { status: earlierUncertain ? 500 : 401 });
    });
    const f = withUnauthorizedRetry(trackSend(inner as any), {
      enabled: () => true,
      isCurrent: () => true,
      refresh: async () => ({ Authorization: 'Bearer new' }),
    });
    const req = new Request('http://example.com/jobs/1/completion', {
      method: 'POST',
      headers: { Authorization: 'Bearer old', 'Content-Type': 'application/json' },
      body: '{}',
    });
    markSdkAuthorized(req, 'Bearer old');
    reqUse(req, { signal: ac.signal });
    let err: any;
    if (earlierUncertain) {
      // An earlier 500 left the outcome unknown; then a 401 resend path is rejected.
      await f(req);
      markAnswered(req);
      err = leaseErr;
    } else {
      err = await f(req).then(
        () => undefined,
        (e) => e
      );
    }
    const out = errUse(err, undefined, req);
    return { out, calls, isProvablyUnsent };
  }

  it('rejection of the resend after a 401 leaves the command provably unsent', async () => {
    const { out, calls, isProvablyUnsent } = await run(false);
    expect(calls).toBe(1);
    expect(isProvablyUnsent(out)).toBe(true);
  });

  it('keeps uncertainty from an earlier attempt', async () => {
    const { out, isProvablyUnsent } = await run(true);
    expect(isProvablyUnsent(out)).toBe(false);
  });
});
