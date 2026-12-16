import { describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';
import { setSendGuard } from '../src/runtime/sendTracking';

const cfg = { CAMUNDA_REST_ADDRESS: 'http://127.0.0.1:1/v2' } as any;

function dump(e: unknown): string {
  const out: string[] = [];
  const seen = new Set<unknown>();
  let cur: any = e;
  while (cur && typeof cur === 'object' && !seen.has(cur)) {
    seen.add(cur);
    out.push(String(cur.message), String(cur.stack), String(cur.name));
    try {
      out.push(JSON.stringify(cur));
    } catch {}
    cur = cur.cause;
  }
  if (cur !== undefined && typeof cur !== 'object') out.push(String(cur));
  return out.join('\n');
}

describe('authProvider: malformed values, pre-send rejections, buffered error bodies', () => {
  // Class: a provider value invalid for Headers reaches an SDK error via the platform's
  // validation message. Every invalid shape must be reported without the raw value.
  for (const [label, hdrs] of [
    ['newline in value', { Authorization: 'Bearer zz-sekret-1\nx' }],
    ['NUL in value', { 'X-Access-Token': 'zz-sekret-2\u0000' }],
    ['non-latin1 value', { 'X-Access-Token': 'zz-sekret-3\u2603' }],
    ['invalid header name', { 'zz-sekret-4 bad name': 'v' }],
  ] as const) {
    it(`rejects ${label} without leaking it`, async () => {
      let sent = 0;
      const client = createCamundaClient({
        fetch: async () => {
          sent++;
          return new Response('{}', { status: 200 });
        },
        env: {},
        config: cfg,
        authProvider: { getAuthHeaders: async () => ({ ...hdrs }) as Record<string, string> },
      });
      const err = await client.getTopology().then(
        () => undefined,
        (e: unknown) => e
      );
      expect(err).toBeDefined();
      expect(sent).toBe(0);
      expect(dump(err)).not.toMatch(/zz-sekret/);
    });
  }

  it('releases provider values of requests rejected before reaching the transport', async () => {
    let n = 0;
    const client: any = createCamundaClient({
      fetch: async () => new Response('{}', { status: 200 }),
      env: {},
      config: cfg,
      authProvider: { getAuthHeaders: async () => ({ 'X-Access-Token': `rot-${++n}-qq` }) },
    });
    for (let i = 0; i < 80; i++) {
      const ac = new AbortController();
      setSendGuard(ac.signal, () => new Error('cutoff'));
      await client._client.get({ url: '/topology', signal: ac.signal }).catch(() => {});
      setSendGuard(ac.signal, undefined);
    }
    // Rotated far past the bounded window: the first values must not stay pinned forever.
    expect(client._outputRedactor()('v rot-1-qq')).toBe('v rot-1-qq');
  });

  for (const status of [429, 503]) {
    it(`cancelling while a ${status} body is buffered is not outcome-unknown`, async () => {
      let releaseBody!: () => void;
      const gotHeaders = new Promise<void>((resolve) => {
        releaseBody = resolve;
      });
      let headersSeen!: () => void;
      const headersArrived = new Promise<void>((r) => {
        headersSeen = r;
      });
      const client: any = createCamundaClient({
        fetch: async (_i: any, init?: any) => {
          const sig: AbortSignal | undefined = init?.signal ?? (_i as Request)?.signal;
          const body = new ReadableStream({
            start(c) {
              headersSeen();
              let done = false;
              sig?.addEventListener('abort', () => {
                if (done) return;
                done = true;
                c.error(Object.assign(new Error('aborted'), { name: 'AbortError' }));
              });
              gotHeaders.then(() => {
                if (done) return;
                done = true;
                c.enqueue(new TextEncoder().encode('{"title":"busy"}'));
                c.close();
              });
            },
          });
          return new Response(body, { status, headers: { 'content-type': 'application/json' } });
        },
        env: {},
        config: cfg,
        authProvider: { getAuthHeaders: async () => ({ 'X-Access-Token': 'tok-buf' }) },
      });
      const { wasSignalSent } = await import('../src/runtime/sendTracking');
      const ac = new AbortController();
      const p = client._client.get({ url: '/topology', signal: ac.signal }).catch(() => {});
      await headersArrived;
      // Let the response headers propagate to send tracking (not blocked on the body).
      for (let i = 0; i < 20; i++) await Promise.resolve();
      await new Promise((r) => setTimeout(r, 5));
      expect(wasSignalSent(ac.signal)).toBe(false);
      ac.abort();
      releaseBody();
      await p;
      expect(wasSignalSent(ac.signal)).toBe(false);
    });
  }
});
