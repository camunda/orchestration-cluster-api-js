import { describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';
import {
  createRedactor,
  MAX_REDACT_INPUT,
  REDACTED,
  TRUNCATED,
} from '../src/runtime/secretRedaction';

/**
 * #792: every OAuth telemetry field (endpoint URL, audience, scopes, error message, retry
 * reason — and the HTTP events of the token request: URL, body preview, error) goes through
 * value-based redaction. No encoding of the client secret may appear in any telemetry event.
 */

const SECRET = 'S3cr3t+/=&"ü-792';

function encodings(s: string): Record<string, string> {
  const b64 = Buffer.from(s, 'utf8').toString('base64');
  return {
    raw: s,
    percent: encodeURIComponent(s),
    form: new URLSearchParams({ x: s }).toString().slice(2),
    base64: b64,
    base64url: b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
    json: JSON.stringify(s).slice(1, -1),
    jsonTwice: JSON.stringify(JSON.stringify(s)).slice(1, -1),
    unicode: [...s]
      .map((c) =>
        [...Array(c.length)]
          .map((_, i) => `\\u${c.charCodeAt(i).toString(16).padStart(4, '0')}`)
          .join('')
      )
      .join(''),
  };
}

function assertClean(events: unknown[]) {
  const text = JSON.stringify(events);
  // The JSON serialization escapes once more; check the decoded event strings too.
  const strings: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === 'string') strings.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(events);
  for (const [name, form] of Object.entries(encodings(SECRET))) {
    for (const s of [text, ...strings]) expect(s.includes(form), `leaked ${name} form`).toBe(false);
  }
}

function sinks() {
  const events: unknown[] = [];
  const push = (e: unknown) => {
    events.push(e);
  };
  return {
    events,
    hooks: {
      beforeRequest: push,
      afterResponse: push,
      requestError: push,
      authStart: push,
      authSuccess: push,
      authError: push,
      retry: push,
    },
  };
}

function client(fetchImpl: (i: any, init?: RequestInit) => Promise<Response>, hooks: any) {
  // The secret is planted in every configured string a telemetry event carries.
  return createCamundaClient({
    fetch: fetchImpl as any,
    config: {
      CAMUNDA_REST_ADDRESS: 'https://api.test',
      CAMUNDA_TOKEN_AUDIENCE: `aud-${SECRET}`,
      CAMUNDA_OAUTH_URL: `https://auth.test/oauth/token/${encodeURIComponent(SECRET)}?k=${encodeURIComponent(SECRET)}`,
      CAMUNDA_OAUTH_RETRY_MAX: 2,
      CAMUNDA_OAUTH_RETRY_BASE_DELAY_MS: 1,
      CAMUNDA_CLIENT_ID: 'id',
      CAMUNDA_CLIENT_SECRET: SECRET,
      CAMUNDA_AUTH_STRATEGY: 'OAUTH',
      CAMUNDA_SDK_LOG_LEVEL: 'silly',
    } as any,
    log: { level: 'silly', transport: () => {} },
    telemetry: { hooks, correlation: true },
  });
}

describe('OAuth telemetry never carries an encoding of the client secret (#792)', () => {
  it.each(Object.entries(encodings(SECRET)))(
    'failure path: error/retry events, secret echoed %s',
    async (_name, form) => {
      const s = sinks();
      const c = client(async () => {
        throw new Error(`token request failed: echoed ${form} in message`);
      }, s.hooks);
      await expect((c as any)._auth.getAuthHeaders()).rejects.toBeTruthy();
      const types = s.events.map((e: any) => e.type);
      expect(types).toContain('auth.start');
      expect(types).toContain('retry');
      expect(types).toContain('auth.error');
      expect(types).toContain('http.error');
      assertClean(s.events);
    }
  );

  it('success path: start/success events (endpoint, audience, scopes), HTTP events', async () => {
    const s = sinks();
    const forms = Object.values(encodings(SECRET));
    const c = client(async () => {
      return new Response(
        JSON.stringify({ access_token: 'tok', expires_in: 3600, scope: `read ${forms.join(' ')}` }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }, s.hooks);
    await (c as any)._auth.getAuthHeaders();
    const types = s.events.map((e: any) => e.type);
    expect(types).toContain('auth.start');
    expect(types).toContain('auth.success');
    expect(types).toContain('http.end');
    assertClean(s.events);
    const success: any = s.events.find((e: any) => e.type === 'auth.success');
    expect(success.scopes).toContain('read');
    expect(success.endpoint).toContain(REDACTED);
    expect(success.audience).toBe(`aud-${REDACTED}`);
  });
});

describe('redaction runs in linear time (#792)', () => {
  it('1 MB adversarial near-miss input is bounded and fast', () => {
    const secret = `${'\\"/'.repeat(20)}Z`;
    const near = JSON.stringify('\\"/'.repeat(20)).slice(1, -1);
    const text = `${near}Y`.repeat(Math.ceil((1 << 20) / (near.length + 1))).slice(0, 1 << 20);
    const redact = createRedactor([secret, `${'a'.repeat(40)}b`, SECRET]);
    const t0 = performance.now();
    const out = redact(text);
    // Safety net, not a correctness signal: generous to absorb CI runner load.
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(out.endsWith(TRUNCATED)).toBe(true);
    expect(out.length).toBeLessThanOrEqual(MAX_REDACT_INPUT + TRUNCATED.length);
    expect(text.startsWith(out.slice(0, -TRUNCATED.length))).toBe(true);
  });

  it('1 MB input full of secret occurrences: every one is redacted, time stays linear', () => {
    const unit = `x ${SECRET} ${encodeURIComponent(SECRET)} ${Buffer.from(SECRET).toString('base64')} `;
    const text = unit.repeat(Math.ceil((1 << 20) / unit.length));
    const redact = createRedactor([SECRET]);
    const t0 = performance.now();
    const out = redact(text);
    expect(performance.now() - t0).toBeLessThan(2000);
    for (const form of Object.values(encodings(SECRET))) expect(out.includes(form)).toBe(false);
    expect(out.split(REDACTED).length - 1).toBeGreaterThan(1000);
  });

  it('long repetitive secret: the work budget stays a hard upper bound on the input cap', () => {
    const redact = createRedactor(['a'.repeat(4096)]);
    const text = 'a'.repeat(1 << 20);
    const t0 = performance.now();
    const out = redact(text);
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(out.includes('a'.repeat(4096))).toBe(false);
  });

  it('cascading collision cleanup is bounded and fails closed', () => {
    const redact = createRedactor(['ab', `a${REDACTED}b`]);
    const n = 20000;
    const text = `${'a'.repeat(n)}${REDACTED}${'b'.repeat(n)}`;
    const t0 = performance.now();
    const out = redact(text);
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(out.includes('ab')).toBe(false);
    expect(out.includes(`a${REDACTED}b`)).toBe(false);
  });
});
