import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FalconTransport,
  falconCommandClient,
  mapJobResult,
  toEngineValue,
} from '../src/runtime/falcon/transport';
import { FakeWebSocket } from './falcon-fake-ws';

/**
 * Issue #1090: the job-command frames carry every field Nano's client frames accept
 * (`ClientFrame::CompleteJob` `adhocResult` / `taskResult` / `businessId`, `FailJob`
 * `retryBackOff` / `variables`, `ThrowError` `variables`), so those commands stay on Falcon.
 * Only fields no frame carries (or values it cannot encode) send the command over REST.
 */

afterEach(() => {
  FakeWebSocket.reset();
  vi.unstubAllGlobals();
});

async function connected() {
  const t = new FalconTransport({ url: 'ws://nano/falcon', WebSocket: FakeWebSocket as any });
  const p = t.connect();
  const ws = await FakeWebSocket.next();
  ws.serverSend({ type: 'welcome', submissionCredits: 1 });
  await p;
  return { t, ws };
}

function restSpy() {
  return {
    completeJob: vi.fn(async () => 'rest'),
    failJob: vi.fn(async () => 'rest'),
    throwJobError: vi.fn(async () => 'rest'),
  };
}

const frameTypeOf: Record<string, string> = {
  completeJob: 'completeJob',
  failJob: 'failJob',
  throwJobError: 'throwError',
};

/** Every frame field except the correlation id. */
const body = (f: any) => {
  const { corr: _corr, ...rest } = f;
  return rest;
};

// [operation, REST request, expected frame (without corr)]
const mapped: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
  [
    'completeJob',
    {
      jobKey: '1',
      variables: { a: 1 },
      businessId: 'order-42',
      result: {
        type: 'userTask',
        denied: true,
        deniedReason: 'no',
        corrections: {
          assignee: 'bob',
          dueDate: '2026-01-01T00:00:00Z',
          followUpDate: '',
          candidateUsers: ['u1'],
          candidateGroups: ['g1'],
          priority: 7,
        },
      },
    },
    {
      type: 'completeJob',
      jobKey: '1',
      variables: { a: 1 },
      businessId: 'order-42',
      taskResult: {
        denied: true,
        denied_reason: 'no',
        corrections: {
          assignee: 'bob',
          due_date: '2026-01-01T00:00:00Z',
          follow_up_date: '',
          candidate_users: ['u1'],
          candidate_groups: ['g1'],
          priority: 7,
        },
      },
    },
  ],
  [
    'completeJob',
    {
      jobKey: '2',
      result: {
        type: 'adHocSubProcess',
        activateElements: [
          { elementId: 'tool_a', variables: { n: 1, x: 1.5, s: 's', b: true, z: null } },
          { elementId: 'tool_b', variables: { l: [1, { k: 'v' }] } },
          { elementId: 'tool_c' },
        ],
        isCompletionConditionFulfilled: false,
        isCancelRemainingInstances: true,
      },
    },
    {
      type: 'completeJob',
      jobKey: '2',
      variables: null,
      adhocResult: {
        activate_elements: [
          {
            element_id: 'tool_a',
            variables: {
              n: { Int: 1 },
              x: { Double: 1.5 },
              s: { Str: 's' },
              b: { Bool: true },
              z: 'Null',
            },
          },
          {
            element_id: 'tool_b',
            variables: { l: { List: [{ Int: 1 }, { Map: { k: { Str: 'v' } } }] } },
          },
          { element_id: 'tool_c' },
        ],
        completion_condition_fulfilled: false,
        cancel_remaining_instances: true,
      },
    },
  ],
  [
    'completeJob',
    { jobKey: '3', result: { type: 'userTask' } },
    { type: 'completeJob', jobKey: '3', variables: null, taskResult: {} },
  ],
  [
    'failJob',
    { jobKey: '4', retries: 2, errorMessage: 'x', retryBackOff: 5000, variables: { v: 1 } },
    {
      type: 'failJob',
      jobKey: '4',
      retries: 2,
      errorMessage: 'x',
      retryBackOff: 5000,
      variables: { v: 1 },
    },
  ],
  [
    'throwJobError',
    { jobKey: '5', errorCode: 'E', errorMessage: 'm', variables: { v: 2 } },
    { type: 'throwError', jobKey: '5', errorCode: 'E', errorMessage: 'm', variables: { v: 2 } },
  ],
];

describe('job-command fields are carried on the Falcon frame', () => {
  it.each(mapped)('%s %o is sent over Falcon with its fields', async (op, req, frame) => {
    const { t, ws } = await connected();
    const rest = restSpy();
    const c: any = falconCommandClient(rest, t);
    void c[op](req).catch(() => {});
    expect((rest as any)[op]).not.toHaveBeenCalled();
    const frames = ws.sentOfType(frameTypeOf[op]);
    expect(frames).toHaveLength(1);
    expect(body(frames[0])).toEqual(frame);
    t.close();
  });

  it.each(mapped)('%s %o: a 429/503 re-sends over REST with the same payload', async (op, req) => {
    for (const status of [429, 503]) {
      const { t, ws } = await connected();
      const rest = restSpy();
      const c: any = falconCommandClient(rest, t);
      const p = c[op](req);
      const frame = ws.sentOfType(frameTypeOf[op])[0];
      ws.serverSend({ type: 'commandResult', corr: frame.corr, status });
      await expect(p).resolves.toBe('rest');
      expect((rest as any)[op]).toHaveBeenCalledTimes(1);
      expect((rest as any)[op].mock.calls[0][0]).toEqual(req);
      t.close();
      FakeWebSocket.reset();
    }
  });

  it('ordinary commands stay byte-identical (no new fields)', async () => {
    const { t, ws } = await connected();
    const c: any = falconCommandClient(restSpy(), t);
    void c.completeJob({ jobKey: '1', businessId: null }).catch(() => {});
    void c.failJob({ jobKey: '2', retries: 1 }).catch(() => {});
    void c.throwJobError({ jobKey: '3', errorCode: 'E', variables: null }).catch(() => {});
    expect(Object.keys(body(ws.sentOfType('completeJob')[0])).sort()).toEqual([
      'jobKey',
      'type',
      'variables',
    ]);
    expect(Object.keys(body(ws.sentOfType('failJob')[0])).sort()).toEqual([
      'errorMessage',
      'jobKey',
      'retries',
      'type',
    ]);
    expect(Object.keys(body(ws.sentOfType('throwError')[0])).sort()).toEqual([
      'errorCode',
      'errorMessage',
      'jobKey',
      'type',
    ]);
    t.close();
  });
});

// Requests no frame can carry: an unknown field, or a value the wire shape cannot encode.
const unmapped: Array<[string, Record<string, unknown>]> = [
  ['completeJob', { jobKey: '1', somethingNew: 1 }],
  ['completeJob', { jobKey: '1', result: { type: 'somethingElse' } }],
  ['completeJob', { jobKey: '1', result: { type: 'userTask', extra: true } }],
  ['completeJob', { jobKey: '1', result: { type: 'userTask', corrections: { color: 'red' } } }],
  ['completeJob', { jobKey: '1', result: { type: 'adHocSubProcess', activateElements: [{}] } }],
  [
    'completeJob',
    {
      jobKey: '1',
      result: {
        type: 'adHocSubProcess',
        activateElements: [{ elementId: 'a', variables: { big: Number.MAX_SAFE_INTEGER + 2 } }],
      },
    },
  ],
  ['completeJob', { jobKey: '1', businessId: 5 }],
  ['failJob', { jobKey: '1', retries: 0, somethingNew: 1 }],
  ['failJob', { jobKey: '1', retries: 0, retryBackOff: 1.5 }],
  ['completeJob', { jobKey: '1', variables: [1] }],
  ['completeJob', { jobKey: '1', variables: 'x' }],
  ['completeJob', { jobKey: '1', variables: 5 }],
  ['failJob', { jobKey: '1', retries: 0, variables: [1] }],
  ['throwJobError', { jobKey: '1', errorCode: 'E', somethingNew: 1 }],
  ['throwJobError', { jobKey: '1', errorCode: 'E', variables: 'x' }],
];

const circular: Record<string, unknown> = { a: 1 };
circular.self = circular;
const circularList: unknown[] = [1];
circularList.push(circularList);
unmapped.push(
  [
    'completeJob',
    {
      jobKey: '1',
      result: {
        type: 'adHocSubProcess',
        activateElements: [{ elementId: 'a', variables: circular }],
      },
    },
  ],
  [
    'completeJob',
    {
      jobKey: '1',
      result: {
        type: 'adHocSubProcess',
        activateElements: [{ elementId: 'a', variables: { l: circularList } }],
      },
    },
  ]
);

describe('unmapped fields still go over REST intact', () => {
  it.each(unmapped)('%s case %#', async (op, req) => {
    const { t, ws } = await connected();
    const rest = restSpy();
    const c: any = falconCommandClient(rest, t);
    await c[op](req);
    // Identity, not deep equality: some cases are circular, and the request must reach REST intact.
    expect((rest as any)[op].mock.calls).toHaveLength(1);
    expect((rest as any)[op].mock.calls[0][0]).toBe(req);
    expect((rest as any)[op].mock.calls[0][1]).toBeUndefined();
    expect(ws.sent.map((s) => JSON.parse(s)).filter((f) => f.jobKey)).toHaveLength(0);
    t.close();
  });

  it('request validation forces REST for a circular result without mapping it', async () => {
    const { t, ws } = await connected();
    const rest: any = { ...restSpy(), _validation: { settings: { req: 'strict' } } };
    const c: any = falconCommandClient(rest, t);
    const req = {
      jobKey: '5',
      result: {
        type: 'adHocSubProcess',
        activateElements: [{ elementId: 'a', variables: circular }],
      },
    };
    await c.completeJob(req);
    expect(rest.completeJob.mock.calls[0][0]).toBe(req);
    expect(ws.sentOfType('completeJob')).toHaveLength(0);
    t.close();
  });

  it('request validation still forces REST for the new fields', async () => {
    const { t, ws } = await connected();
    const rest: any = { ...restSpy(), _validation: { settings: { req: 'strict' } } };
    const c: any = falconCommandClient(rest, t);
    const req = { jobKey: '4', retries: 1, retryBackOff: 10, variables: { a: 1 } };
    await c.failJob(req);
    expect(rest.failJob).toHaveBeenCalledWith(req, undefined);
    expect(ws.sentOfType('failJob')).toHaveLength(0);
    t.close();
  });

  // A value the frame encoder cannot encode (a circular reference; bigint is encoded as a
  // string) throws before anything reaches the wire: the command must fall back to REST with
  // its original payload instead of rejecting.
  const circular = (): Record<string, unknown> => {
    const o: Record<string, unknown> = { a: 1 };
    o.self = o;
    return o;
  };
  it.each([
    ['completeJob', { jobKey: '5', variables: circular() }],
    ['failJob', { jobKey: '5', retries: 1, variables: circular() }],
    ['throwJobError', { jobKey: '5', errorCode: 'E', variables: circular() }],
  ] as Array<[string, Record<string, unknown>]>)(
    '%s with an unencodable variable goes over REST',
    async (op, req) => {
      const { t, ws } = await connected();
      const rest = restSpy();
      const c: any = falconCommandClient(rest, t);
      await expect(c[op](req)).resolves.toBe('rest');
      expect((rest as any)[op]).toHaveBeenCalledTimes(1);
      expect((rest as any)[op].mock.calls[0][0]).toBe(req);
      expect(ws.sent.map((s) => JSON.parse(s)).filter((f) => f.jobKey)).toHaveLength(0);
      t.close();
    }
  );
});

describe('wire-shape helpers', () => {
  it('mapJobResult: absent result maps to no fields', () => {
    expect(mapJobResult(undefined)).toEqual({});
    expect(mapJobResult(null)).toEqual({});
  });

  it('toEngineValue encodes the externally tagged engine Value', () => {
    expect(toEngineValue({ a: [null, true, 2, 2.5, 'x'] })).toEqual({
      Map: { a: { List: ['Null', { Bool: true }, { Int: 2 }, { Double: 2.5 }, { Str: 'x' }] } },
    });
    expect(typeof toEngineValue(Number.NaN)).toBe('symbol');
  });

  it('toEngineValue keeps REST semantics: toJSON objects and class instances go over REST', () => {
    expect(typeof toEngineValue({ at: new Date(0) })).toBe('symbol');
    expect(typeof toEngineValue({ x: { toJSON: () => 'y' } })).toBe('symbol');
    class K {
      a = 1;
    }
    expect(typeof toEngineValue({ k: new K() })).toBe('symbol');
    expect(toEngineValue(Object.assign(Object.create(null), { a: 1 }))).toEqual({
      Map: { a: { Int: 1 } },
    });
  });

  it('arrays with serialization hooks or a foreign prototype go over REST', () => {
    const own = Object.assign([1], { toJSON: () => ['serialized'] });
    expect(typeof toEngineValue(own)).toBe('symbol');
    expect(typeof toEngineValue({ a: own })).toBe('symbol');
    class MyArr extends Array<number> {
      toJSON() {
        return ['serialized'];
      }
    }
    expect(typeof toEngineValue(MyArr.from([1]))).toBe('symbol');
    expect(typeof mapJobResult({ type: 'userTask', corrections: { candidateUsers: own } })).toBe(
      'symbol'
    );
    // Sparse arrays: holes serialize as null, which Nano cannot deserialize as a string.
    for (const k of ['candidateUsers', 'candidateGroups']) {
      // biome-ignore lint/suspicious/noSparseArray: the hole is the case under test
      const sparse = ['a', , 'b'];
      expect(typeof mapJobResult({ type: 'userTask', corrections: { [k]: sparse } })).toBe(
        'symbol'
      );
    }
    const els = Object.assign([{ elementId: 'original' }], {
      toJSON: () => [{ elementId: 'serialized' }],
    });
    expect(typeof mapJobResult({ type: 'adHocSubProcess', activateElements: els })).toBe('symbol');
    expect(toEngineValue([1])).toEqual({ List: [{ Int: 1 }] });
  });

  it('toEngineValue keeps a variable named __proto__ as an own key', () => {
    const v = toEngineValue(JSON.parse('{"__proto__":{"kept":"value"}}')) as any;
    expect(Object.keys(v.Map)).toEqual(['__proto__']);
    expect(JSON.parse(JSON.stringify(v))).toEqual(
      JSON.parse('{"Map":{"__proto__":{"Map":{"kept":{"Str":"value"}}}}}')
    );
  });

  it('mapJobResult: a correction priority outside i32 goes over REST', () => {
    const r = (priority: number) => mapJobResult({ type: 'userTask', corrections: { priority } });
    expect(typeof r(2147483648)).toBe('symbol');
    expect(typeof r(-2147483649)).toBe('symbol');
    expect(r(2147483647)).toEqual({ taskResult: { corrections: { priority: 2147483647 } } });
  });
});
