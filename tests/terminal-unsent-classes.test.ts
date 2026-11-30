import { describe, expect, it } from 'vitest';
import { runTerminalAction, terminalActionsSettled } from '../src/runtime/jobActions';
import { installSendTracking, isProvablyUnsent, trackSend } from '../src/runtime/sendTracking';

/** Issue #753 — review round: unsent detection through cause chains, and dequeue re-check. */
describe('isProvablyUnsent walks the cause chain', () => {
  async function sentError(): Promise<Error> {
    let errHook: any;
    let reqHook: any;
    const client = {
      interceptors: {
        request: { use: (f: any) => (reqHook = f) },
        error: { use: (f: any) => (errHook = f) },
      },
    };
    installSendTracking(client);
    const req = {};
    const signal = {};
    reqHook(req, { signal });
    const f = trackSend(() => Promise.reject(new TypeError('socket reset')));
    try {
      await f(req as any);
    } catch (e) {
      return errHook(e, undefined, req);
    }
    throw new Error('unreachable');
  }

  it('treats a wrapped post-send transport error as possibly sent', async () => {
    const inner = await sentError();
    expect(isProvablyUnsent(inner)).toBe(false);
    expect(isProvablyUnsent(new Error('wrapped', { cause: inner }))).toBe(false);
    expect(isProvablyUnsent(new Error('w2', { cause: new Error('w1', { cause: inner }) }))).toBe(
      false
    );
  });

  it('treats a wrapped status / outcomeUnknown error as sent', () => {
    expect(
      isProvablyUnsent(new Error('w', { cause: Object.assign(new Error('x'), { status: 400 }) }))
    ).toBe(false);
    expect(
      isProvablyUnsent(
        new Error('w', { cause: Object.assign(new Error('x'), { outcomeUnknown: true }) })
      )
    ).toBe(false);
  });

  it('still reports a plain pre-send error (and a cyclic cause) as unsent', () => {
    expect(isProvablyUnsent(new Error('interceptor rejected'))).toBe(true);
    const a: any = new Error('a');
    a.cause = a;
    expect(isProvablyUnsent(a)).toBe(true);
  });
});

describe('runTerminalAction skipIfAttempted', () => {
  it('skips the automatic failJob when a command queued ahead of it was sent and rejected', async () => {
    const job = {};
    const rejected = Object.assign(new Error('bad'), { status: 400 });
    const p = runTerminalAction(job, 'complete', () => Promise.reject(rejected)).catch(() => {});
    await terminalActionsSettled(job);
    await p;
    let sent = false;
    const out = await runTerminalAction(
      job,
      'fail',
      async () => {
        sent = true;
      },
      { skipIfAttempted: true }
    );
    expect(out).toBe('skipped');
    expect(sent).toBe(false);
  });

  it('still sends the automatic failJob when earlier commands were provably unsent', async () => {
    const job = {};
    await runTerminalAction(job, 'complete', () => Promise.reject(new Error('local'))).catch(
      () => {}
    );
    const out = await runTerminalAction(job, 'fail', async () => {}, { skipIfAttempted: true });
    expect(out).toBe('sent');
  });
});
