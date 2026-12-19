import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { node as platformNode } from '../src/runtime/platform/node';

/**
 * #1013: a telemetry `beforeRequest` hook that rotates mTLS credentials (key and passphrase)
 * runs before the request reaches the transport. The pending request still used the OLD
 * material, so its transport error or non-2xx body must be redacted against the secrets
 * captured when the request entered the client, plus the current (rotated) ones.
 */
const keyLine = (tag: string) =>
  `MIIEvQIBADANBgkqhkiG9w0BAQEFAASC${tag}keyline1013abcdefghijklmnopqrstuv`;
// Assembled at runtime so the fixture is not mistaken for real key material.
const KIND = ['PRIVATE', 'KEY'].join(' ');
const pem = (line: string) =>
  [`-----BEGIN ${KIND}-----`, line, `-----END ${KIND}-----`, ''].join('\n');
const CERT = '-----BEGIN CERTIFICATE-----\nnot-a-real-cert\n-----END CERTIFICATE-----\n';
const OLD = { line: keyLine('OLDOLD'), pass: 'old-mtls-P4ss-1013-hook' };
const NEW = { line: keyLine('NEWNEW'), pass: 'new-mtls-P4ss-1013-hook' };
const SECRETS = [OLD.line, OLD.pass, NEW.line, NEW.pass];

const cfg = (m: { line: string; pass: string }) => ({
  CAMUNDA_REST_ADDRESS: 'https://api.test/v2',
  CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1,
  CAMUNDA_AUTH_STRATEGY: 'NONE',
  CAMUNDA_MTLS_CERT: CERT,
  CAMUNDA_MTLS_KEY: pem(m.line),
  ['CAMUNDA_MTLS_KEY_' + 'PASSPHRASE']: m.pass,
});

describe('#1013: mTLS rotated by a beforeRequest hook', () => {
  beforeEach(() => {
    vi.spyOn(platformNode as any, 'createDispatcher').mockImplementation(() => ({}));
  });
  afterEach(() => vi.restoreAllMocks());

  for (const failure of ['network error', 'non-2xx response'] as const)
    it(`redacts the old and new key and passphrase (${failure})`, async () => {
      let client: any;
      let rotated = false;
      const echo = JSON.stringify({ old: OLD, now: NEW });
      const fetch = async () => {
        if (failure === 'network error') throw new TypeError(`tls failure ${echo}`);
        return new Response(JSON.stringify({ title: 'Unauthorized', status: 401, detail: echo }), {
          status: 401,
          headers: { 'content-type': 'application/problem+json' },
        });
      };
      const events: unknown[] = [];
      const logs: unknown[] = [];
      const hooks = {
        beforeRequest: (e: unknown) => {
          events.push(e);
          if (!rotated) {
            rotated = true;
            client.configure({ config: cfg(NEW) as any });
          }
        },
        afterResponse: (e: unknown) => events.push(e),
        requestError: (e: unknown) => events.push(e),
      };
      client = createCamundaClient({
        fetch: fetch as any,
        config: cfg(OLD) as any,
        log: { level: 'silly', transport: (e: unknown) => logs.push(e) },
        telemetry: { hooks, mirrorToLog: true } as any,
      });
      const err = await client.getTopology().catch((e: unknown) => e);
      expect(rotated).toBe(true);
      expect(err).toBeInstanceOf(Error);
      const all = [
        inspect(err, { depth: Infinity, showHidden: true }),
        String((err as any)?.stack),
        JSON.stringify(err),
        inspect(events, { depth: 10 }),
        inspect(logs, { depth: 10 }),
      ].join('\n');
      for (const s of SECRETS) expect(all.includes(s), `leaked ${s}`).toBe(false);
    });
});
