/**
 * Await `p`, but fail with a clear error after `ms` instead of hanging until the test-runner
 * timeout (or passing silently when nothing awaits the result).
 */
export function bounded<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${what} did not complete within ${ms}ms (stalled)`)),
      ms
    );
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/** Default bound on waiting for the transport selection to open a socket. */
export const SOCKET_WAIT_MS = 4000;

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
   *
   * Bounded: a transport selection that stalls and never opens a socket fails the test with a
   * clear error after `timeoutMs` instead of hanging until the runner's test timeout.
   */
  static async next(timeoutMs: number = SOCKET_WAIT_MS): Promise<FakeWebSocket> {
    let resolveClaim: ((ws: FakeWebSocket) => void) | undefined;
    const claim = FakeWebSocket.claim((r) => {
      resolveClaim = r;
    });
    let ws: FakeWebSocket;
    try {
      ws = await bounded(
        claim,
        timeoutMs,
        `no Falcon socket was opened within ${timeoutMs}ms: transport selection`
      );
    } catch (e) {
      // Withdraw the waiter so a later socket is not claimed by an abandoned wait.
      FakeWebSocket.waiters = FakeWebSocket.waiters.filter((w) => w !== resolveClaim);
      throw e;
    }
    await new Promise((r) => setTimeout(r, 0));
    return ws;
  }
  private static claim(
    onWait: (resolve: (ws: FakeWebSocket) => void) => void
  ): Promise<FakeWebSocket> {
    const unclaimed = FakeWebSocket.instances.find((w) => !w.claimed);
    if (unclaimed) {
      unclaimed.claimed = true;
      return Promise.resolve(unclaimed);
    }
    return new Promise((resolve) => {
      onWait(resolve);
      FakeWebSocket.waiters.push(resolve);
    });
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
