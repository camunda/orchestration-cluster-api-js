import { describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { runTerminalAction, terminalState } from '../src/runtime/jobActions';
import { createJobProxy } from '../src/runtime/threadJobProxy';

/**
 * Issue #763 — one terminal state machine per activation (idle → terminal-sent → settled).
 *
 * - A valid (handler-issued) command is never discarded unless an earlier command may
 *   have been applied (settled).
 * - No request follows a settled terminal, and the automatic failJob never follows a
 *   handler command that reached the broker (terminal-sent), whatever the interleaving.
 * - The handler's error is logged as soon as the handler settles, not when its in-flight
 *   command does.
 */

const rejected = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });
const unsent = () => new Error('body could not be serialized'); // no status, never sent
const ok = () => Promise.resolve();

type Outcome = 'ok' | '400' | 'unsent' | 'unknown';
const sendWith = (o: Outcome) => () =>
  o === 'ok'
    ? ok()
    : Promise.reject(
        o === '400'
          ? rejected(400)
          : o === 'unknown'
            ? Object.assign(new Error('reset'), { outcomeUnknown: true })
            : unsent()
      );

describe('terminal state machine (runTerminalAction)', () => {
  // Every first outcome × {handler, automatic} follow-up: the whole decision table.
  const table: Array<{
    first: Outcome;
    state: 'idle' | 'terminal-sent' | 'settled';
    handlerFollowUp: 'sent' | 'skipped';
    automaticFollowUp: 'sent' | 'skipped';
  }> = [
    { first: 'ok', state: 'settled', handlerFollowUp: 'skipped', automaticFollowUp: 'skipped' },
    {
      first: 'unknown',
      state: 'settled',
      handlerFollowUp: 'skipped',
      automaticFollowUp: 'skipped',
    },
    { first: '400', state: 'terminal-sent', handlerFollowUp: 'sent', automaticFollowUp: 'skipped' },
    { first: 'unsent', state: 'idle', handlerFollowUp: 'sent', automaticFollowUp: 'sent' },
  ];
  for (const row of table) {
    for (const automatic of [false, true]) {
      it(`first command ${row.first} → ${row.state}; a later ${automatic ? 'automatic failJob' : 'handler command'} is ${automatic ? row.automaticFollowUp : row.handlerFollowUp}`, async () => {
        const job = {};
        expect(terminalState(job)).toBe('idle');
        await runTerminalAction(job, 'fail', sendWith(row.first)).catch(() => undefined);
        expect(terminalState(job)).toBe(row.state);
        const send = vi.fn(ok);
        const out = await runTerminalAction(job, automatic ? 'fail' : 'complete', send, {
          automatic,
        });
        const expected = automatic ? row.automaticFollowUp : row.handlerFollowUp;
        expect(out).toBe(expected);
        expect(send).toHaveBeenCalledTimes(expected === 'sent' ? 1 : 0);
      });
    }
  }

  it('the automatic failJob decides in its own turn: a handler command queued ahead of it and rejected with a response suppresses it', async () => {
    const job = {};
    // Both issued in the same tick; the handler command is first in line.
    const handler = runTerminalAction(job, 'complete', sendWith('400')).catch(() => undefined);
    const autoSend = vi.fn(ok);
    const auto = runTerminalAction(job, 'fail', autoSend, { automatic: true });
    await handler;
    expect(await auto).toBe('skipped');
    expect(autoSend).not.toHaveBeenCalled();
  });

  // A 5xx other than 503 (e.g. 504 after generic retries) leaves the outcome unknown, for
  // every terminal command (cancelWorkflow included); 4xx and 503 are definitive rejections.
  for (const [status, state] of [
    [500, 'settled'],
    [502, 'settled'],
    [504, 'settled'],
    [503, 'terminal-sent'],
    [400, 'terminal-sent'],
    [409, 'terminal-sent'],
    [404, 'settled'],
  ] as const) {
    for (const command of ['complete', 'fail', 'error', 'cancelWorkflow'] as const) {
      it(`${command} failing with HTTP ${status} leaves the activation ${state}`, async () => {
        const job = {};
        await runTerminalAction(job, command, () => Promise.reject(rejected(status))).catch(
          () => undefined
        );
        expect(terminalState(job)).toBe(state);
        const send = vi.fn(ok);
        await runTerminalAction(job, 'complete', send);
        expect(send).toHaveBeenCalledTimes(state === 'settled' ? 0 : 1);
      });
    }
  }

  it('marks the activation terminal-sent while the first command is in flight', async () => {
    const job = {};
    let release!: () => void;
    const p = runTerminalAction(job, 'complete', () => new Promise<void>((r) => (release = r)));
    await new Promise((r) => setTimeout(r, 0));
    expect(terminalState(job)).toBe('terminal-sent');
    release();
    await p;
    expect(terminalState(job)).toBe('settled');
  });
});

describe('JobWorker: handler errors are logged when the handler settles', () => {
  it('logs the handler error while its terminal command is still in flight', async () => {
    let releaseCompletion!: () => void;
    const completionGate = new Promise<void>((r) => (releaseCompletion = r));
    let completionReceived!: () => void;
    const completionSeen = new Promise<void>((r) => (completionReceived = r));
    let activated = false;
    const json = (s: number, body: unknown) =>
      new Response(s === 204 ? null : JSON.stringify(body), {
        status: s,
        headers: { 'Content-Type': 'application/json' },
      });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (/\/jobs\/activation\b/.test(url)) {
        const jobs = activated
          ? []
          : [
              {
                jobKey: '2251799813685249',
                type: 't',
                processInstanceKey: '2251799813685250',
                processDefinitionKey: '2251799813685251',
                bpmnProcessId: 'p',
                processDefinitionVersion: 1,
                elementId: 'e',
                elementInstanceKey: '2251799813685252',
                retries: 3,
                deadline: '2099-01-01T00:00:00.000Z',
                variables: {},
                customHeaders: {},
                worker: 'w',
                tenantId: '<default>',
                jobLeaseToken: null,
                kind: 'BPMN_ELEMENT',
                listenerEventType: 'UNSPECIFIED',
                rootProcessInstanceKey: null,
                userTask: null,
                tags: [],
              },
            ];
        activated = true;
        return json(200, { jobs });
      }
      if (/\/completion$/.test(url)) {
        completionReceived();
        await completionGate;
        return json(204, null);
      }
      return json(204, null);
    });
    const logs: any[] = [];
    let handlerSettled!: () => void;
    const settled = new Promise<void>((r) => (handlerSettled = r));
    const client = createCamundaClient({
      config: {
        CAMUNDA_REST_ADDRESS: 'http://localhost:8080',
        CAMUNDA_AUTH_STRATEGY: 'NONE',
        CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1,
      } as any,
      fetch: fetchMock as unknown as typeof fetch,
      log: { level: 'debug', transport: (e: any) => logs.push(e) },
    } as any);
    const worker = client.createJobWorker({
      jobType: 't',
      maxParallelJobs: 1,
      pollIntervalMs: 5,
      jobHandler: async (job) => {
        try {
          void job.complete().catch(() => undefined);
          await completionSeen; // the command is on the wire and stalls there
          throw new Error('handler boom');
        } finally {
          handlerSettled();
        }
      },
    });
    await settled;
    const logged = () =>
      logs.some(
        (e) =>
          e.level === 'error' &&
          e.args?.[0] === 'job.handler.error' &&
          e.args?.[1]?.message === 'handler boom'
      );
    // The completion is still stalled: the handler's error must already be logged.
    for (let i = 0; i < 50 && !logged(); i++) await new Promise((r) => setTimeout(r, 2));
    expect(logged()).toBe(true);
    releaseCompletion();
    await worker.stopGracefully({ waitUpToMs: 2000 });
  });
});

describe('threaded job proxy: accepted terminal commands are snapshotted', () => {
  it('a payload mutated after each command was issued does not change or invalidate it', async () => {
    const proxy = createJobProxy({ jobKey: '1', processInstanceKey: '2' }, {});
    const variables: Record<string, unknown> = { a: 1 };
    const reason: any = { errorMessage: 'x', variables: { b: 1 } };
    const error: any = { errorCode: 'E', variables: { c: 1 } };
    await proxy.complete(variables);
    await proxy.fail(reason);
    await proxy.error(error);
    variables.a = 2;
    variables.fn = () => undefined;
    reason.variables.fn = () => undefined;
    error.variables.b = 9;
    const actions = proxy._terminalActions as Array<{ method: string; args: any[] }>;
    expect(actions.map((a) => a.method)).toEqual(['completeJob', 'failJob', 'throwJobError']);
    expect(actions[0].args[0].variables).toEqual({ a: 1 });
    expect(actions[1].args[0].variables).toEqual({ b: 1 });
    expect(actions[2].args[0].variables).toEqual({ c: 1 });
    expect(() => structuredClone(actions.map((a) => a.args))).not.toThrow();
  });
});
