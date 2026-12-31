// Falcon transport errors. Kept in their own tiny module so they can be exported
// from the package root (for `instanceof` checks) without pulling the lazily
// imported Falcon transport into the eager import graph.

/**
 * Thrown when the gateway sends a Falcon frame that omits a field the protocol
 * requires (a `commandResult` with no `status`, an `instanceCompleted` with no
 * `processInstanceKey`). Such a frame signals an engine or protocol fault, so it
 * is surfaced instead of being defaulted to a benign-looking value.
 *
 * @experimental Falcon (Nano) is experimental and for internal testing only. It may change or be removed in any release, without notice.
 */
export class MalformedFrameError extends Error {
  constructor(
    readonly frameType: string,
    readonly detail: string,
    readonly frame: unknown
  ) {
    super(`malformed Falcon '${frameType}' frame: ${detail}`);
    this.name = 'MalformedFrameError';
  }
}

/**
 * A frame was still unanswered when its link dropped: its outcome is unknown.
 * @internal
 */
export class FalconLinkLostError extends Error {
  constructor() {
    super('falcon closed');
    this.name = 'FalconLinkLostError';
  }
}

/**
 * Thrown when a Falcon create is not granted a submission credit within the
 * configured timeout. On Falcon, admission backpressure is expressed by the
 * server withholding submission credits, so treat this as "the server is
 * backpressured": back off, do not retry in a tight loop. The create was never
 * sent, so its outcome is not uncertain: retrying cannot create a duplicate.
 *
 * @experimental Falcon (Nano) is experimental and for internal testing only. It may change or be removed in any release, without notice.
 */
export class SubmissionTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(
      `create not submitted: no submission credit granted within ${timeoutMs}ms (server is applying admission backpressure); nothing was sent, so it is safe to retry after backing off`
    );
    this.name = 'SubmissionTimeoutError';
  }
}

/**
 * Thrown when a WebSocket opens but the gateway does not complete the Falcon
 * handshake (no `welcome` frame) within `CAMUNDA_FALCON_CONNECT_TIMEOUT_MS`, e.g.
 * because a proxy blackholes the upgrade or the gateway is busy. With
 * `CAMUNDA_WORKER_TRANSPORT=falcon` the connect is retried with backoff; with `auto`
 * the worker falls back to REST while Falcon is re-probed in the background.
 *
 * @experimental Falcon (Nano) is experimental and for internal testing only. It may change or be removed in any release, without notice.
 */
export class ConnectTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(
      `falcon handshake stalled: no gateway welcome within ${timeoutMs}ms (WebSocket upgrade may be blocked or blackholed by intervening infra)`
    );
    this.name = 'ConnectTimeoutError';
  }
}

/**
 * Thrown when the Falcon transport is selected but no WebSocket implementation
 * is available: the runtime has no global `WebSocket` (Node.js < 22) and the
 * optional peer dependency `ws` is not installed.
 *
 * @experimental Falcon (Nano) is experimental and for internal testing only. It may change or be removed in any release, without notice.
 */
export class FalconUnavailableError extends Error {
  constructor(readonly reason: string) {
    super(`Falcon transport unavailable: ${reason}`);
    this.name = 'FalconUnavailableError';
  }
}
