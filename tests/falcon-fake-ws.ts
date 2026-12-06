/** In-memory WebSocket double for the Falcon tests. */
export class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  private static waiters: Array<(ws: FakeWebSocket) => void> = [];
  static reset() {
    FakeWebSocket.instances = [];
    FakeWebSocket.waiters = [];
  }
  /**
   * Resolve with the next socket opened (or the first not yet handed out), once
   * the transport has wired its handlers onto it (they are attached in a later
   * microtask than the constructor call, so wait one macrotask).
   */
  static async next(): Promise<FakeWebSocket> {
    const ws = await FakeWebSocket.claim();
    await new Promise((r) => setTimeout(r, 0));
    return ws;
  }
  private static claim(): Promise<FakeWebSocket> {
    const unclaimed = FakeWebSocket.instances.find((w) => !w.claimed);
    if (unclaimed) {
      unclaimed.claimed = true;
      return Promise.resolve(unclaimed);
    }
    return new Promise((resolve) => FakeWebSocket.waiters.push(resolve));
  }

  claimed = false;
  sent: string[] = [];
  closedWith: number | undefined;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(
    readonly url: string,
    readonly init?: unknown
  ) {
    FakeWebSocket.instances.push(this);
    const w = FakeWebSocket.waiters.shift();
    if (w) {
      this.claimed = true;
      w(this);
    }
  }
  send(data: string) {
    this.sent.push(data);
  }
  close(code?: number) {
    this.closedWith = code;
    queueMicrotask(() => this.onclose?.());
  }
  serverSend(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  sentOfType(type: string): any[] {
    return this.sent.map((s) => JSON.parse(s)).filter((f) => f.type === type);
  }
}
