import { describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';
import { allKeys } from '../src/runtime/configSchema';
import { hydrateConfig, redactUrlUserinfo } from '../src/runtime/unifiedConfiguration';

/**
 * #987: a password in the userinfo of a URL-valued config value must not appear in the
 * redacted configuration (toRedactedObject / toDisplayString) nor in the `config.hydrated`
 * and `config.reconfigured` debug lines. Redaction is applied to every key, so the
 * class-scoped check below injects a userinfo password into every config key at once.
 */
const PW = 'SNTNLpw987xyz';
const USER = 'SNTNLuser987';
const REST = `http://${USER}:${PW}@127.0.0.1:9`;
const OAUTH = `http://${USER}:${PW}@127.0.0.1:9/token`;

function capture() {
  const lines: string[] = [];
  const transport = (e: any) => lines.push(JSON.stringify(e));
  return { lines, transport };
}

const baseOauth = {
  CAMUNDA_AUTH_STRATEGY: 'OAUTH',
  CAMUNDA_CLIENT_ID: 'x',
  CAMUNDA_CLIENT_SECRET: 'y-secret-value',
  CAMUNDA_OAUTH_URL: OAUTH,
};

describe('URL userinfo redaction (#987)', () => {
  it('masks userinfo, fails closed for scheme-less values, leaves plain values', () => {
    expect(redactUrlUserinfo(REST)).toBe('http://***@127.0.0.1:9');
    expect(redactUrlUserinfo(`${USER}:${PW}@host:1`)).toBe('***@host:1');
    expect(redactUrlUserinfo('https://a.b/c?x=1')).toBe('https://a.b/c?x=1');
    expect(redactUrlUserinfo(`https://a.b,http://u:${PW}@c`)).toBe('https://a.b,http://***@c');
  });

  it('masks userinfo containing commas, and noncanonical / network-relative authorities', () => {
    const cases = [
      `https://${USER},x:${PW},y@host/token`,
      `https://a.b,http://${USER},q:${PW}@c`,
      `//${USER}:${PW}@host`,
      `http:/${USER}:${PW}@host`,
      `https:///${USER}:${PW}@host`,
      `http:\\\\${USER}:${PW}@host`,
      `http:${USER}:${PW}@host`,
    ];
    for (const c of cases) {
      const r = redactUrlUserinfo(c);
      expect(r, c).not.toContain(PW);
      expect(r, c).not.toContain(USER);
      expect(r, c).toContain('***@');
    }
    expect(redactUrlUserinfo(`//${USER}:${PW}@host`)).toBe('//***@host');
    expect(redactUrlUserinfo(`https:///${USER}:${PW}@host`)).toBe('https:///***@host');
  });

  it('whitespace inside userinfo is not a boundary (tab, space, CR, LF, other)', () => {
    const head = PW.slice(0, 6);
    const tail = PW.slice(6);
    for (const ws of ['\t', ' ', '\r', '\n', '\r\n', '\f', '\v', '\u00a0']) {
      for (const c of [
        `http://${USER}:${head}${ws}${tail}@host/token`,
        `http://${USER}${ws}x:${PW}@host`,
        `${USER}:${head}${ws}${tail}@host`,
      ]) {
        const r = redactUrlUserinfo(c);
        expect(r, JSON.stringify(c)).not.toContain(head);
        expect(r, JSON.stringify(c)).not.toContain(tail);
        expect(r, JSON.stringify(c)).not.toContain(USER);
      }
    }
    expect(redactUrlUserinfo(`http://u:${head}\t${tail}@host/token`)).toBe('http://***@host/token');
  });

  it('backslash inside userinfo is not a boundary (non-special schemes allow it)', () => {
    const head = PW.slice(0, 6);
    const tail = PW.slice(6);
    for (const c of [
      `postgres://${USER}:${head}\\${tail}@host/db`,
      `http://${USER}\\x:${PW}@host`,
      `${USER}:${head}\\${tail}@host`,
      `http:\\\\${USER}:${head}\\${tail}@host`,
    ]) {
      const r = redactUrlUserinfo(c);
      expect(r, c).not.toContain(head);
      expect(r, c).not.toContain(tail);
      expect(r, c).not.toContain(USER);
    }
    expect(redactUrlUserinfo(`postgres://u:${head}\\${tail}@host/db`)).toBe(
      'postgres://***@host/db'
    );
  });

  it('redacted object and display string contain no userinfo for REST and OAuth URLs', () => {
    const cfg = hydrateConfig({ env: { CAMUNDA_REST_ADDRESS: REST, ...baseOauth } as any });
    const red = cfg.toRedactedObject();
    const text = JSON.stringify(red) + cfg.toDisplayString();
    expect(text).not.toContain(PW);
    expect(text).not.toContain(USER);
    expect(red.CAMUNDA_REST_ADDRESS).toBe('http://***@127.0.0.1:9');
    expect(red.CAMUNDA_OAUTH_URL).toBe('http://***@127.0.0.1:9/token');
  });

  // A valid paired mTLS configuration whose every value carries userinfo: validation
  // succeeds, so no key is skipped by a validation error.
  const ui = (h: string) => `https://${USER}:${PW}@${h}`;
  const pairedMtls = {
    CAMUNDA_MTLS_CERT: ui('cert.example/cert.pem'),
    CAMUNDA_MTLS_KEY: ui('key.example/key.pem'),
    CAMUNDA_MTLS_KEY_PASSPHRASE: ui('pass.example'),
    CAMUNDA_MTLS_CA: ui('ca.example/ca.pem'),
    CAMUNDA_MTLS_CERT_PATH: ui('certpath.example/c.pem'),
    CAMUNDA_MTLS_KEY_PATH: ui('keypath.example/k.pem'),
    CAMUNDA_MTLS_CA_PATH: ui('capath.example/ca.pem'),
  };

  function leaks(s: string) {
    return s.includes(PW) || s.includes(USER);
  }

  it('every config key is covered, alongside a valid paired mTLS config, in logs and errors', () => {
    for (const k of allKeys()) {
      const env = {
        CAMUNDA_REST_ADDRESS: 'http://h:1',
        ...pairedMtls,
        [k]: `http://${USER}:${PW}@h:1`,
      } as any;
      let red: Record<string, unknown> | undefined;
      try {
        red = hydrateConfig({ env }).toRedactedObject() as Record<string, unknown>;
      } catch (e: any) {
        // typed keys (booleans, numbers, enums) reject the value; the error must not leak it
        const text = `${e?.message ?? ''} ${JSON.stringify(e?.errors ?? e?.issues ?? '')}`;
        expect(leaks(text), k).toBe(false);
        continue;
      }
      // success-path assertions live outside the try so their failures are not swallowed
      expect(leaks(JSON.stringify(red)), k).toBe(false);
      // the paired mTLS keys were redacted, not skipped
      for (const m of Object.keys(pairedMtls)) expect(red[m], `${k}/${m}`).toBeDefined();
    }
  });

  it('config.hydrated and config.reconfigured do not leak userinfo of a valid paired mTLS config', () => {
    const { lines, transport } = capture();
    const config = { CAMUNDA_REST_ADDRESS: REST, CAMUNDA_AUTH_STRATEGY: 'NONE', ...pairedMtls };
    const client = createCamundaClient({
      config: config as any,
      log: { level: 'debug', transport },
    });
    client.configure({ config: config as any, log: { level: 'debug', transport } } as any);
    const hydrated = lines.filter((l) => l.includes('config.hydrated'));
    const reconf = lines.filter((l) => l.includes('config.reconfigured'));
    expect(hydrated.length).toBeGreaterThan(0);
    expect(reconf.length).toBeGreaterThan(0);
    for (const l of lines) expect(leaks(l), l).toBe(false);
    for (const l of [...hydrated, ...reconf]) expect(l).toContain('CAMUNDA_MTLS_CA_PATH');
  });

  for (const [name, config] of [
    ['CAMUNDA_REST_ADDRESS', { CAMUNDA_REST_ADDRESS: REST, CAMUNDA_AUTH_STRATEGY: 'NONE' }],
    ['CAMUNDA_OAUTH_URL', { CAMUNDA_REST_ADDRESS: 'http://127.0.0.1:9', ...baseOauth }],
  ] as const) {
    it(`config.hydrated and config.reconfigured do not leak ${name} userinfo`, () => {
      const { lines, transport } = capture();
      const client = createCamundaClient({
        config: config as any,
        log: { level: 'debug', transport },
      });
      client.configure({ config: config as any, log: { level: 'debug', transport } } as any);
      const hydrated = lines.filter((l) => l.includes('config.hydrated'));
      const reconf = lines.filter((l) => l.includes('config.reconfigured'));
      expect(hydrated.length).toBeGreaterThan(0);
      expect(reconf.length).toBeGreaterThan(0);
      for (const l of [...hydrated, ...reconf]) {
        expect(l).not.toContain(PW);
        expect(l).toContain('***@127.0.0.1:9');
      }
    });
  }
});
