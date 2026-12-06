import { describe, expect, it } from 'vitest';
import { createClient } from '../src/gen/client';
import { installAuthInterceptor } from '../src/runtime/installAuthInterceptor';

/**
 * A request sent through a client that configure() has replaced (e.g. a retry in
 * backoff) goes to the old endpoint, but the auth callbacks read the new configuration.
 * It must never carry the new credentials to the old server (PR 844).
 */
function setup(gate?: Promise<void>, entered?: () => void, fail = false) {
  const sent: Request[] = [];
  const client = createClient({
    baseUrl: 'http://a.example',
    fetch: (async (r: Request) => {
      sent.push(r);
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as any,
    throwOnError: true,
  });
  let current = true;
  installAuthInterceptor(
    client,
    () => 'BEARER',
    async () => {
      entered?.();
      if (gate) await gate;
      if (fail) throw new Error('lookup failed');
      return { Authorization: 'Bearer for-b' };
    },
    () => current
  );
  return { client, sent, supersede: () => (current = false) };
}

describe('auth interceptor on a superseded client', () => {
  it('sends with credentials while the client is current', async () => {
    const { client, sent } = setup();
    await client.get({ url: '/x' });
    expect(sent[0].headers.get('Authorization')).toBe('Bearer for-b');
  });

  it('refuses to send once the client was replaced before the send', async () => {
    const { client, sent, supersede } = setup();
    supersede();
    await expect(client.get({ url: '/x' })).rejects.toThrow(/configuration changed/);
    expect(sent).toHaveLength(0);
  });

  it('refuses to send when the client is replaced during the async credential lookup', async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    let signal!: () => void;
    const inLookup = new Promise<void>((r) => (signal = r));
    const { client, sent, supersede } = setup(gate, signal);
    const p = client.get({ url: '/x' });
    // Supersede only once the credential lookup has started, so the post-lookup check is exercised.
    await inLookup;
    supersede();
    open();
    await expect(p).rejects.toThrow(/configuration changed/);
    expect(sent).toHaveLength(0);
  });

  it('refuses to send when the client is replaced during a credential lookup that rejects', async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    let signal!: () => void;
    const inLookup = new Promise<void>((r) => (signal = r));
    const { client, sent, supersede } = setup(gate, signal, true);
    const p = client.get({ url: '/x' });
    await inLookup;
    supersede();
    open();
    await expect(p).rejects.toThrow(/configuration changed/);
    expect(sent).toHaveLength(0);
  });
});
