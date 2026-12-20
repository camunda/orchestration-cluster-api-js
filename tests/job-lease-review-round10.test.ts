import { afterEach, describe, expect, it, vi } from 'vitest';
import { _snapshotPayload } from '../src/runtime/camundaCore';
import { FalconTransport, falconCommandClient } from '../src/runtime/falcon/transport';
import { FakeWebSocket } from './falcon-fake-ws';

/**
 * Issue #1025 — review round 10 (PR #1088). Defect classes: (1) handle-less Falcon
 * acknowledgements settled in whatever registry the client holds when the ack lands rather
 * than the one the command was issued under; (2) payload snapshots that serialize
 * differently from the caller's payload.
 */

afterEach(() => {
  FakeWebSocket.reset();
  vi.unstubAllGlobals();
});

describe('handle-less Falcon acknowledgements settle in the issuing registry', () => {
  it('a registry swap while a completion is pending does not touch the new registry', async () => {
    const t = new FalconTransport({ url: 'ws://nano/falcon', WebSocket: FakeWebSocket as any });
    const p = t.connect();
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome', submissionCredits: 1 });
    await p;
    const a = { confirmRemoved: vi.fn() };
    const b = { confirmRemoved: vi.fn() };
    const rest: any = { _leaseRegistry: a, completeJob: vi.fn(async () => 'rest') };
    const c: any = falconCommandClient(rest, t);
    const done = c.completeJob({ jobKey: '9', variables: {} });
    rest._leaseRegistry = b;
    const frame = ws.sentOfType('completeJob')[0];
    ws.serverSend({ type: 'commandResult', corr: frame.corr, status: 204 });
    await done;
    expect(a.confirmRemoved).toHaveBeenCalledWith('9');
    expect(b.confirmRemoved).not.toHaveBeenCalled();
    t.close();
  });
});

describe('_snapshotPayload preserves the JSON the payload would send', () => {
  const wire = (v: unknown) =>
    JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));

  it('keeps a prototype toJSON()', () => {
    class Money {
      constructor(readonly cents: number) {}
      toJSON() {
        return `${this.cents / 100} EUR`;
      }
    }
    const body = { variables: { price: new Money(150) } };
    const copy = _snapshotPayload(body);
    expect(wire(copy)).toBe(wire(body));
  });

  it('handles a bigint next to a function', () => {
    const body = { key: 1n, fn: () => 1, nested: { a: 1 } };
    const copy = _snapshotPayload(body);
    expect(wire(copy)).toBe(wire(body));
    expect(copy).not.toBe(body);
  });

  it('is a deep copy for plain payloads', () => {
    const body = { variables: { a: [1, 2] }, key: 5n };
    const copy = _snapshotPayload(body);
    body.variables.a.push(3);
    expect(copy.variables.a).toEqual([1, 2]);
    expect(copy.key).toBe(5n);
  });
});
