/**
 * Issue #836: mTLS / custom-CA settings must actually reach the TLS handshake of BOTH the
 * REST requests and the OAuth token request. A local HTTPS server signed by a private CA
 * demands a client certificate signed by the same CA; requests succeed only if the SDK
 * applies CAMUNDA_MTLS_* to the connection (Node's fetch ignores `agent`; it needs a
 * `dispatcher`).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';

let dir: string;
let server: https.Server;
let base: string;
const seen: { url: string; authorized: boolean }[] = [];

function sh(args: string[]) {
  execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
}

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtls-real-'));
  sh([
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=test-ca',
    '-keyout',
    'ca.key',
    '-out',
    'ca.pem',
  ]);
  fs.writeFileSync(path.join(dir, 'san.ext'), 'subjectAltName=DNS:localhost,IP:127.0.0.1\n');
  for (const n of ['server', 'client']) {
    sh([
      'req',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-subj',
      `/CN=${n}`,
      '-keyout',
      `${n}.key`,
      '-out',
      `${n}.csr`,
    ]);
    sh([
      'x509',
      '-req',
      '-in',
      `${n}.csr`,
      '-CA',
      'ca.pem',
      '-CAkey',
      'ca.key',
      '-CAcreateserial',
      '-days',
      '1',
      '-extfile',
      'san.ext',
      '-out',
      `${n}.pem`,
    ]);
  }
  const r = (f: string) => fs.readFileSync(path.join(dir, f));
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
        res.end(JSON.stringify({ access_token: 'tok', expires_in: 3600, token_type: 'Bearer' }));
      } else {
        res.end(
          JSON.stringify({
            validLicense: true,
            licenseType: 'x',
            isCommercial: false,
            expiresAt: null,
          })
        );
      }
    }
  );
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  base = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((ok) => server?.close(ok));
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('mTLS against a real HTTPS server (issue #836)', () => {
  it('applies client cert + private CA to REST and OAuth token requests', async () => {
    seen.length = 0;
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
    });
    await camunda.getLicense();
    expect(seen.some((s) => s.url.startsWith('/oauth'))).toBe(true);
    expect(seen.some((s) => s.url.includes('license'))).toBe(true);
    expect(seen.every((s) => s.authorized)).toBe(true);
  });

  it('applies a CA-only configuration (custom CA, no client cert) to server verification', async () => {
    const r = (f: string) => fs.readFileSync(path.join(dir, f));
    const caOnly = https.createServer(
      { key: r('server.key'), cert: r('server.pem') },
      (_req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            validLicense: true,
            licenseType: 'x',
            isCommercial: false,
            expiresAt: null,
          })
        );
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
});
