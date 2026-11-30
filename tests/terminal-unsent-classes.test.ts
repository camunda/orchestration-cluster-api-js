import { describe, expect, it } from 'vitest';
import { normalizeError } from '../src/runtime/errors';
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

describe('normalizeError preserves send provenance', () => {
  async function sentErrorOf(make: () => unknown): Promise<unknown> {
    let errHook: any;
    let reqHook: any;
    installSendTracking({
      interceptors: {
        request: { use: (f: any) => (reqHook = f) },
        error: { use: (f: any) => (errHook = f) },
      },
    });
    const req = {};
    reqHook(req, { signal: {} });
    try {
      await trackSend(() => Promise.reject(make()))(req as any);
    } catch (e) {
      return errHook(e, undefined, req);
    }
    throw new Error('unreachable');
  }
  const shapes: Record<string, () => unknown> = {
    abort: () => Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }),
    validation: () => Object.assign(new Error('validation failed'), { code: 'VALIDATION_ERROR' }),
    auth: () => Object.assign(new Error('x'), { name: 'AuthError' }),
    network: () => new TypeError('socket reset'),
    unknown: () => new Error('boom'),
  };
  for (const [name, make] of Object.entries(shapes)) {
    it(`keeps a post-send ${name} error classified as possibly sent`, async () => {
      const raw = await sentErrorOf(make);
      expect(isProvablyUnsent(raw)).toBe(false);
      expect(isProvablyUnsent(normalizeError(raw, { opId: 'cancelProcessInstance' }))).toBe(false);
    });
  }
  it('keeps outcomeUnknown on a normalized cancellation', () => {
    const c = Object.assign(new Error('Cancelled'), { name: 'AbortError', outcomeUnknown: true });
    expect(isProvablyUnsent(normalizeError(c))).toBe(false);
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

describe('pre-send transport failures are not marked sent', () => {
  async function attempt(errHook: any, reqHook: any, signal: object, err: unknown) {
    const req = {};
    reqHook(req, { signal });
    try {
      await trackSend(() => Promise.reject(err))(req as any);
    } catch (e) {
      return errHook(e, undefined, req);
    }
    throw new Error('unreachable');
  }
  function hooks() {
    const h: any = {};
    installSendTracking({
      interceptors: {
        request: { use: (f: any) => (h.req = f) },
        error: { use: (f: any) => (h.err = f) },
      },
    });
    return h;
  }
  const preSend = (code: string, syscall: string) =>
    Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error(code), { code, syscall }),
    });

  it.each([
    ['ECONNREFUSED', 'connect'],
    ['ENOTFOUND', 'getaddrinfo'],
  ])('%s is provably unsent', async (code, syscall) => {
    const h = hooks();
    const e = await attempt(h.err, h.req, {}, preSend(code, syscall));
    expect(isProvablyUnsent(e)).toBe(true);
  });

  it('keeps retry-wide evidence of an earlier unknown outcome', async () => {
    const h = hooks();
    const signal = {};
    await attempt(h.err, h.req, signal, new TypeError('socket reset'));
    const e = await attempt(h.err, h.req, signal, preSend('ECONNREFUSED', 'connect'));
    expect(isProvablyUnsent(e)).toBe(false);
  });
});
