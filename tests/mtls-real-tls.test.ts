/**
 * Issue #836: mTLS / custom-CA settings must actually reach the TLS handshake of BOTH the
 * REST requests and the OAuth token request. A local HTTPS server signed by a private CA
 * demands a client certificate signed by the same CA; requests succeed only if the SDK
 * applies CAMUNDA_MTLS_* to the connection (Node's fetch ignores `agent`; it needs a
 * `dispatcher`).
 *
 * Issue #851 (CNSA 1.0 / P-256 readiness): the PKI is generated with CNSA 1.0 keys (ECDSA
 * P-384, RSA-3072) and, as a compatibility case, an ECDSA P-256 CA. The default
 * configuration must keep connecting whatever chain the server presents; weak user-supplied
 * mTLS keys only produce a warning.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';
import type { LogEvent } from '../src/runtime/logger';

type KeyAlg = 'P-256' | 'P-384' | 'RSA-2048' | 'RSA-3072';
/** Algorithms below CNSA 1.0: they must connect, and warn once naming every source. */
const WEAK: Partial<Record<KeyAlg, string>> = { 'P-256': 'EC P-256', 'RSA-2048': 'RSA-2048' };

// Keys come from Node (named-curve encoding; some openssl builds such as LibreSSL emit
// explicit EC parameters, which TLS rejects) and an explicit digest is passed because some
// openssl builds default EC signatures to SHA-1.
const digest = (alg: KeyAlg) => (alg === 'P-256' || alg === 'RSA-2048' ? '-sha256' : '-sha384');
function writeKey(dir: string, file: string, alg: KeyAlg) {
  const { privateKey } =
    alg === 'RSA-3072' || alg === 'RSA-2048'
      ? crypto.generateKeyPairSync('rsa', { modulusLength: alg === 'RSA-2048' ? 2048 : 3072 })
      : crypto.generateKeyPairSync('ec', {
          namedCurve: alg === 'P-256' ? 'prime256v1' : 'secp384r1',
        });
  fs.writeFileSync(path.join(dir, file), privateKey.export({ type: 'pkcs8', format: 'pem' }));
}

/** Private CA + server + client certs, all with keys of `alg`, in a fresh temp dir. */
function makePki(alg: KeyAlg): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtls-real-'));
  const sh = (args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
  writeKey(dir, 'ca.key', alg);
  sh([
    'req',
    '-x509',
    '-new',
    '-key',
    'ca.key',
    digest(alg),
    '-days',
    '1',
    '-subj',
    '/CN=test-ca',
    '-out',
    'ca.pem',
  ]);
  fs.writeFileSync(path.join(dir, 'san.ext'), 'subjectAltName=DNS:localhost,IP:127.0.0.1\n');
  for (const n of ['server', 'client']) {
    writeKey(dir, `${n}.key`, alg);
    sh(['req', '-new', '-key', `${n}.key`, digest(alg), '-subj', `/CN=${n}`, '-out', `${n}.csr`]);
    sh([
      'x509',
      '-req',
      '-in',
      `${n}.csr`,
      '-CA',
      'ca.pem',
      '-CAkey',
      'ca.key',
      digest(alg),
      '-CAcreateserial',
      '-days',
      '1',
      '-extfile',
      'san.ext',
      '-out',
      `${n}.pem`,
    ]);
  }
  return dir;
}

const LICENSE = JSON.stringify({
  validLicense: true,
  licenseType: 'x',
  isCommercial: false,
  expiresAt: null,
});

const weakWarnings = (events: LogEvent[]) =>
  events.filter(
    (e) => e.level === 'warn' && e.args.some((a) => /weaker than CNSA 1\.0/.test(String(a)))
  );

describe.each<KeyAlg>(['P-384', 'RSA-3072', 'P-256', 'RSA-2048'])(
  'mTLS against a real HTTPS server, %s PKI (issues #836, #851)',
  (alg) => {
    let dir: string;
    let server: https.Server;
    let base: string;
    const seen: { url: string; authorized: boolean }[] = [];
    const r = (f: string) => fs.readFileSync(path.join(dir, f));

    beforeAll(async () => {
      dir = makePki(alg);
      server = https.createServer(
        {
          key: r('server.key'),
          cert: r('server.pem'),
          ca: r('ca.pem'),
          requestCert: true,
          rejectUnauthorized: true,
        },
        (req, res) => {
          seen.push({ url: req.url ?? '', authorized: (req.socket as any).authorized === true });
          res.setHeader('Content-Type', 'application/json');
          if (req.url?.startsWith('/oauth')) {
            res.end(
              JSON.stringify({ access_token: 'tok', expires_in: 3600, token_type: 'Bearer' })
            );
          } else {
            res.end(LICENSE);
          }
        }
      );
      await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
      base = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }, 60_000);

    afterAll(async () => {
      await new Promise((ok) => server?.close(ok));
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    });

    it('applies client cert + private CA to REST and OAuth token requests', async () => {
      seen.length = 0;
      const events: LogEvent[] = [];
      const camunda = createCamundaClient({
        config: {
          CAMUNDA_REST_ADDRESS: base,
          CAMUNDA_AUTH_STRATEGY: 'OAUTH',
          CAMUNDA_CLIENT_ID: 'id',
          CAMUNDA_CLIENT_SECRET: 'secret',
          CAMUNDA_OAUTH_URL: `${base}/oauth/token`,
          CAMUNDA_TOKEN_AUDIENCE: 'aud',
          CAMUNDA_MTLS_CERT_PATH: path.join(dir, 'client.pem'),
          CAMUNDA_MTLS_KEY_PATH: path.join(dir, 'client.key'),
          CAMUNDA_MTLS_CA_PATH: path.join(dir, 'ca.pem'),
          CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1,
          CAMUNDA_OAUTH_RETRY_MAX: 1,
        } as any,
        log: { level: 'warn', transport: (e) => void events.push(e) },
      });
      await camunda.getLicense();
      expect(seen.some((s) => s.url.startsWith('/oauth'))).toBe(true);
      expect(seen.some((s) => s.url.includes('license'))).toBe(true);
      expect(seen.every((s) => s.authorized)).toBe(true);
      // Weak material is warned about exactly once (never rejected); CNSA 1.0 material is silent.
      const warned = weakWarnings(events);
      const weak = WEAK[alg];
      if (weak) {
        // Each detection path is asserted separately: key, client certificate and CA.
        expect(warned).toHaveLength(1);
        const msg = warned[0].args.map(String).join(' ');
        expect(msg).toContain(`client key: ${weak}`);
        expect(msg).toContain(`client certificate (CN=client): ${weak}`);
        expect(msg).toContain(`CA certificate (CN=test-ca): ${weak}`);
        expect(msg).toMatch(/P-384 or RSA-3072/);
      } else {
        expect(warned).toHaveLength(0);
      }
    });

    it('applies a CA-only configuration (custom CA, no client cert) to server verification', async () => {
      const caOnly = https.createServer(
        { key: r('server.key'), cert: r('server.pem') },
        (_req, res) => {
          res.setHeader('Content-Type', 'application/json');
          res.end(LICENSE);
        }
      );
      await new Promise<void>((ok) => caOnly.listen(0, '127.0.0.1', ok));
      try {
        const camunda = createCamundaClient({
          config: {
            CAMUNDA_REST_ADDRESS: `https://127.0.0.1:${(caOnly.address() as AddressInfo).port}`,
            CAMUNDA_AUTH_STRATEGY: 'NONE',
            CAMUNDA_MTLS_CA: fs.readFileSync(path.join(dir, 'ca.pem'), 'utf8'),
            CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1,
          } as any,
        });
        const lic = await camunda.getLicense();
        expect(lic).toBeTruthy();
      } finally {
        await new Promise((ok) => caOnly.close(ok));
      }
    });
  }
);

describe('weak mTLS key warning (issue #851)', () => {
  const makeWeak = (dir: string) =>
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=weak'].concat([
        '-keyout',
        'k.pem',
        '-out',
        'c.pem',
      ]),
      { cwd: dir, stdio: 'ignore' }
    );

  it('inspects OpenSSL TRUSTED CERTIFICATE PEM blocks', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtls-weak-'));
    try {
      makeWeak(dir);
      execFileSync(
        'openssl',
        ['x509', '-in', 'c.pem', '-addtrust', 'serverAuth', '-trustout', '-out', 't.pem'],
        { cwd: dir, stdio: 'ignore' }
      );
      const ca = fs.readFileSync(path.join(dir, 't.pem'), 'utf8');
      expect(ca).toContain('BEGIN TRUSTED CERTIFICATE');
      const events: LogEvent[] = [];
      createCamundaClient({
        config: {
          CAMUNDA_REST_ADDRESS: 'http://127.0.0.1:1',
          CAMUNDA_AUTH_STRATEGY: 'NONE',
          CAMUNDA_MTLS_CA: ca,
        } as any,
        log: { level: 'warn', transport: (e) => void events.push(e) },
      });
      const warned = weakWarnings(events);
      expect(warned).toHaveLength(1);
      expect(warned[0].args.map(String).join(' ')).toContain('CA certificate (CN=weak): RSA-2048');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('warns through the logger settings passed to configure()', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtls-weak-'));
    try {
      makeWeak(dir);
      const events: LogEvent[] = [];
      const camunda = createCamundaClient({
        config: {
          CAMUNDA_REST_ADDRESS: 'http://127.0.0.1:1',
          CAMUNDA_AUTH_STRATEGY: 'NONE',
        } as any,
        log: { level: 'error' },
      });
      camunda.configure({
        config: {
          CAMUNDA_REST_ADDRESS: 'http://127.0.0.1:1',
          CAMUNDA_AUTH_STRATEGY: 'NONE',
          CAMUNDA_MTLS_CERT_PATH: path.join(dir, 'c.pem'),
          CAMUNDA_MTLS_KEY_PATH: path.join(dir, 'k.pem'),
        } as any,
        log: { level: 'warn', transport: (e) => void events.push(e) },
      });
      const warned = weakWarnings(events);
      expect(warned).toHaveLength(1);
      expect(warned[0].args.map(String).join(' ')).toContain('client key: RSA-2048');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
