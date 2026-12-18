// Errors undici raises while validating a request, before any socket is opened, prove the
// request was not sent: a non-idempotent create must report NetworkSdkError, not
// OutcomeUnknownSdkError (https://github.com/camunda/orchestration-cluster-api-js/issues/1075).
// Each case drives the real global fetch so the test tracks undici's actual error shapes.
import { describe, expect, it } from 'vitest';
import { createCamundaClient, isOutcomeUnknownSdkError, isSdkError } from '../src';
import { isRequestNotSentError } from '../src/runtime/retry';

const deploy = (c: any) =>
  c
    .createDeployment({
      resources: [new File(['<xml/>'], 'p.bpmn', { type: 'application/xml' })],
    })
    .then(
      () => undefined,
      (e: unknown) => e
    );

function client(address: string, fetchImpl?: any) {
  return createCamundaClient({
    config: {
      CAMUNDA_REST_ADDRESS: address,
      CAMUNDA_AUTH_STRATEGY: 'NONE',
      CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1,
    } as any,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  } as any);
}

const realFetch = (input: any, init?: any) => globalThis.fetch(input, init);

// Each entry yields a fetch that fails before connecting, with undici's real error.
const CASES: Record<string, { address: string; fetch?: any }> = {
  'bad port (blocked port 9)': { address: 'http://127.0.0.1:9' },
  'unknown scheme': {
    address: 'http://127.0.0.1:1',
    fetch: (input: any) => realFetch(String(input.url ?? input).replace(/^http:/, 'ftp:')),
  },
  'invalid URL': { address: 'http://127.0.0.1:1', fetch: () => realFetch('http://') },
  'URL with credentials': {
    address: 'http://127.0.0.1:1',
    fetch: () => realFetch('http://u:p@127.0.0.1:1/'),
  },
  'invalid header value': {
    address: 'http://127.0.0.1:1',
    fetch: (input: any) => realFetch(String(input.url), { headers: { a: 'x\ny' } }),
  },
  'invalid header name': {
    address: 'http://127.0.0.1:1',
    fetch: (input: any) => realFetch(String(input.url), { headers: { 'a b': 'x' } }),
  },
};

describe('pre-send validation errors are classified as not sent (#1075)', () => {
  for (const [name, { address, fetch }] of Object.entries(CASES)) {
    it(`${name}: createDeployment raises NetworkSdkError, not OutcomeUnknownSdkError`, async () => {
      const err: any = await deploy(client(address, fetch));
      expect(isSdkError(err)).toBe(true);
      expect(isOutcomeUnknownSdkError(err)).toBe(false);
      expect(err.name).toBe('NetworkSdkError');
    });
  }

  it('a call cancelled before dispatch is a cancellation, not an unknown outcome', async () => {
    let called = 0;
    const p: any = (
      client('http://127.0.0.1:1', async () => {
        called++;
        throw new TypeError('fetch failed');
      }) as any
    ).createDeployment({
      resources: [new File(['<xml/>'], 'p.bpmn', { type: 'application/xml' })],
    });
    p.cancel();
    const err: any = await p.then(
      () => undefined,
      (e: unknown) => e
    );
    expect(called).toBe(0);
    expect(err.name).toBe('CancelSdkError');
    expect(isOutcomeUnknownSdkError(err)).toBe(false);
  });

  it('an unrecognised code-less transport error still yields OutcomeUnknownSdkError', async () => {
    const fetch = async () => {
      throw new TypeError('fetch failed', { cause: new Error('other side closed') });
    };
    const err: any = await deploy(client('http://127.0.0.1:1', fetch));
    expect(isOutcomeUnknownSdkError(err)).toBe(true);
  });

  it('matches messages exactly: a lookalike or coded error is not recognised', () => {
    expect(isRequestNotSentError(new Error('bad port'))).toBe(true);
    expect(isRequestNotSentError(new Error('a bad port somewhere'))).toBe(false);
    expect(isRequestNotSentError(Object.assign(new Error('bad port'), { code: 'X' }))).toBe(false);
  });
});

// A failure raised while following a redirect happens AFTER the request reached the server,
// so a create must stay outcome-unknown (no duplicate-creating retry), for every
// redirect-reachable validation failure (blocked port, non-HTTP(S) scheme).
describe('validation failures after a followed redirect are not "not sent" (#1075)', () => {
  const targets: Record<string, string> = {
    'redirect to a blocked port': 'http://127.0.0.1:9/v2/deployments',
    'redirect to an unknown scheme': 'ftp://127.0.0.1/v2/deployments',
    // undici's redirect URL parser throws a coded ERR_INVALID_URL for this Location.
    'redirect to a malformed Location': 'http://',
  };
  for (const [name, location] of Object.entries(targets)) {
    it(`${name}: POST reached the server, so createDeployment is OutcomeUnknownSdkError`, async () => {
      const { createServer } = await import('node:http');
      let posts = 0;
      const server = createServer((req, res) => {
        if (req.method === 'POST') posts++;
        req.resume();
        req.on('end', () => {
          res.writeHead(307, { location });
          res.end();
        });
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
      try {
        const port = (server.address() as any).port;
        const err: any = await deploy(client(`http://127.0.0.1:${port}`));
        expect(posts).toBe(1);
        expect(isOutcomeUnknownSdkError(err)).toBe(true);
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
    });
  }
});
