/**
 * Issue #873: with mTLS / a private CA configured, the Falcon socket carries the TLS material
 * through the `ws` package (Node) instead of falling back to REST. The material is the very
 * object the REST transport uses; without `ws` the worker stays on REST and says why once.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { createCamundaClient } from '../src';
import { getMtlsDispatcher, getMtlsMaterial } from '../src/runtime/auth';
import {
  _setTransportLoader,
  closeFalconTransport,
  selectWorkerTransport,
} from '../src/runtime/falcon/selection';
import { _setWsImporter, FalconTransport } from '../src/runtime/falcon/transport';
import type { LogEvent } from '../src/runtime/logger';
import { FakeWebSocket } from './falcon-fake-ws';

afterEach(() => {
  _setWsImporter();
  _setTransportLoader();
  FakeWebSocket.reset();
});

const TLS = {
  CAMUNDA_MTLS_CERT: '-----BEGIN CERTIFICATE-----\nY2VydA==\n-----END CERTIFICATE-----\n',
  CAMUNDA_MTLS_KEY: '-----BEGIN PRIVATE KEY-----\na2V5\n-----END PRIVATE KEY-----\n',
  CAMUNDA_MTLS_CA: '-----BEGIN CERTIFICATE-----\nY2E=\n-----END CERTIFICATE-----\n',
  CAMUNDA_MTLS_KEY_PASSPHRASE: 'pass',
};

function client(mode: 'auto' | 'falcon', extra: Record<string, unknown> = {}, events?: LogEvent[]) {
  const fetch = vi.fn(async () =>
    Response.json({ nano: { falconPath: '/falcon' } }, { status: 200 })
  ) as any;
  return createCamundaClient({
    config: {
      CAMUNDA_REST_ADDRESS: 'https://nano:8443',
      CAMUNDA_AUTH_STRATEGY: 'NONE',
      CAMUNDA_WORKER_TRANSPORT: mode,
      ...TLS,
      ...extra,
    } as any,
    fetch,
    log: events ? { level: 'info', transport: (e) => void events.push(e) } : undefined,
  });
}

describe('Falcon over custom TLS: selection (issue #873)', () => {
  it.each(['auto', 'falcon'] as const)(
    'mode %s: the ws socket gets the same CA, cert, key and passphrase as REST',
    async (mode) => {
      _setWsImporter(async () => ({ WebSocket: FakeWebSocket }));
      const c = client(mode);
      const sel = selectWorkerTransport(c as any);
      const ws = await FakeWebSocket.next();
      ws.serverSend({ type: 'welcome', heartbeatMs: 0 });
      expect((await sel).kind).toBe('falcon');
      const cfg = c.getConfig() as any;
      const material = getMtlsMaterial(cfg)!;
      // REST builds its dispatcher from this exact cached material.
      expect(getMtlsDispatcher(cfg)).toBeDefined();
      expect(getMtlsMaterial(cfg)).toBe(material);
      const init = ws.init as Record<string, unknown>;
      expect(ws.url).toBe('wss://nano:8443/falcon');
      expect(init.ca).toBe(material.ca);
      expect(init.cert).toBe(material.cert);
      expect(init.key).toBe(material.key);
      expect(init.passphrase).toBe(material.passphrase);
      expect(material).toEqual({
        ca: TLS.CAMUNDA_MTLS_CA,
        cert: TLS.CAMUNDA_MTLS_CERT,
        key: TLS.CAMUNDA_MTLS_KEY,
        passphrase: TLS.CAMUNDA_MTLS_KEY_PASSPHRASE,
      });
      closeFalconTransport(c as any);
    }
  );

  it('uses ws even when a global WebSocket exists (it cannot carry TLS options)', async () => {
    const global = vi.fn();
    vi.stubGlobal('WebSocket', global);
    try {
      _setWsImporter(async () => ({ WebSocket: FakeWebSocket }));
      const c = client('falcon');
      const sel = selectWorkerTransport(c as any);
      (await FakeWebSocket.next()).serverSend({ type: 'welcome', heartbeatMs: 0 });
      expect((await sel).kind).toBe('falcon');
      expect(global).not.toHaveBeenCalled();
      closeFalconTransport(c as any);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('auto without ws: stays on REST, opens no socket, logs the reason once', async () => {
    _setWsImporter(async () => {
      throw new Error('Cannot find module ws');
    });
    const events: LogEvent[] = [];
    const c = client('auto', {}, events);
    expect((await selectWorkerTransport(c as any)).kind).toBe('rest');
    expect(await selectWorkerTransport(c as any)).toEqual({ kind: 'rest' });
    expect(FakeWebSocket.instances).toHaveLength(0);
    const why = events.filter((e) => e.args.some((a) => /"ws"/.test(String(a))));
    expect(why).toHaveLength(1);
    expect(String(why[0].args.join(' '))).toMatch(/job workers use REST/);
    closeFalconTransport(c as any);
  });

  it('forced falcon without ws: rejects with an actionable error', async () => {
    _setWsImporter(async () => {
      throw new Error('Cannot find module ws');
    });
    const c = client('falcon');
    await expect(selectWorkerTransport(c as any)).rejects.toThrow(/"ws".*CAMUNDA_WORKER_TRANSPORT/);
    closeFalconTransport(c as any);
  });

  it('a transport built with tls refuses to dial without ws (never silently drops TLS)', async () => {
    _setWsImporter(async () => {
      throw new Error('Cannot find module ws');
    });
    vi.stubGlobal('WebSocket', FakeWebSocket);
    try {
      const t = new FalconTransport({ url: 'wss://x/falcon', tls: { ca: 'ca' } });
      await expect(t.connect()).rejects.toThrow(/"ws"/);
      expect(FakeWebSocket.instances).toHaveLength(0);
      t.close();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

/** Private CA + server + client certs (P-384) in a fresh temp dir. */
function makePki(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'falcon-mtls-'));
  const sh = (args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
  const key = (f: string) =>
    sh(['genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-384', '-out', f]);
  key('ca.key');
  sh([
    'req',
    '-x509',
    '-new',
    '-key',
    'ca.key',
    '-sha384',
    '-days',
    '1',
    '-subj',
    '/CN=test-ca',
    '-out',
    'ca.pem',
  ]);
  fs.writeFileSync(path.join(dir, 'san.ext'), 'subjectAltName=DNS:localhost,IP:127.0.0.1\n');
  for (const n of ['server', 'client']) {
    key(`${n}.key`);
    sh(['req', '-new', '-key', `${n}.key`, '-sha384', '-subj', `/CN=${n}`, '-out', `${n}.csr`]);
    sh([
      'x509',
      '-req',
      '-in',
      `${n}.csr`,
      '-CA',
      'ca.pem',
      '-CAkey',
      'ca.key',
      '-sha384',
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

describe('Falcon over mTLS against a real server that requires a client certificate', () => {
  let dir: string;
  let server: https.Server;
  let wss: WebSocketServer;
  let base: string;
  const authorized: boolean[] = [];
  const r = (f: string) => fs.readFileSync(path.join(dir, f), 'utf8');

  beforeAll(async () => {
    dir = makePki();
    server = https.createServer({
      key: r('server.key'),
      cert: r('server.pem'),
      ca: r('ca.pem'),
      requestCert: true,
      rejectUnauthorized: true,
    });
    wss = new WebSocketServer({ server, path: '/falcon' });
    wss.on('connection', (sock, req) => {
      authorized.push((req.socket as any).authorized === true);
      sock.send(JSON.stringify({ type: 'welcome', heartbeatMs: 0, submissionCredits: 1 }));
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    base = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 60_000);

  afterAll(async () => {
    wss?.close();
    await new Promise((ok) => server?.close(ok));
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('accepts the Falcon handshake when the client presents its certificate', async () => {
    authorized.length = 0;
    const c = createCamundaClient({
      config: {
        CAMUNDA_REST_ADDRESS: base,
        CAMUNDA_AUTH_STRATEGY: 'NONE',
        CAMUNDA_WORKER_TRANSPORT: 'falcon',
        CAMUNDA_FALCON_CONNECT_TIMEOUT_MS: 10_000,
        CAMUNDA_MTLS_CERT_PATH: path.join(dir, 'client.pem'),
        CAMUNDA_MTLS_KEY_PATH: path.join(dir, 'client.key'),
        CAMUNDA_MTLS_CA_PATH: path.join(dir, 'ca.pem'),
      } as any,
    });
    const sel = await selectWorkerTransport(c as any);
    expect(sel.kind).toBe('falcon');
    expect(authorized).toEqual([true]);
    closeFalconTransport(c as any);
  });

  it('rejects the handshake without the client certificate', async () => {
    authorized.length = 0;
    const t = new FalconTransport({
      url: `${base.replace('https', 'wss')}/falcon`,
      tls: { ca: r('ca.pem') },
      connectTimeoutMs: 10_000,
    });
    await expect(t.connect()).rejects.toThrow();
    t.close();
    expect(authorized).toEqual([]);
  });
});

describe('Falcon custom TLS: review hardening (issue #873)', () => {
  it('inspection of a transport (and of the client holding it) never prints TLS secrets', async () => {
    const { inspect } = await import('node:util');
    const t = new FalconTransport({
      url: 'wss://x/falcon',
      tls: { key: TLS.CAMUNDA_MTLS_KEY, passphrase: 'pa55phrase-secret' },
    });
    const out = inspect({ holder: { transport: t } }, { depth: null, showHidden: true });
    expect(out).not.toContain('a2V5');
    expect(out).not.toContain('pa55phrase-secret');
    expect(JSON.stringify(Object.getOwnPropertyNames(t))).not.toMatch(/tls/);
    t.close();
  });

  it('an active mTLS Falcon worker client does not expose the key under deep inspection', async () => {
    const { inspect } = await import('node:util');
    _setWsImporter(async () => ({ WebSocket: FakeWebSocket }));
    const c = client('falcon');
    const sel = selectWorkerTransport(c as any);
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome', heartbeatMs: 0 });
    const s = await sel;
    // The fake records its constructor options (key included), like a real TLS socket retains them:
    // the socket itself must be unreachable from the client.
    expect(JSON.stringify((ws as any).init ?? {})).toContain('a2V5');
    expect(s.kind).toBe('falcon');
    const out = inspect({ c, s }, { depth: null, showHidden: true });
    expect(out).not.toContain('a2V5');
    closeFalconTransport(c as any);
  });

  it.each(['cert', 'key', 'ca'] as const)(
    'in-place rotation of the %s file changes the selection key (same paths)',
    async (which) => {
      const { falconSelectionKey } = await import('../src/runtime/falcon/selection');
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'falcon-rot-'));
      try {
        const files = { cert: 'c.pem', key: 'k.pem', ca: 'ca.pem' };
        for (const f of Object.values(files)) fs.writeFileSync(path.join(dir, f), `v1-${f}`);
        const c = createCamundaClient({
          config: {
            CAMUNDA_REST_ADDRESS: 'https://nano:8443',
            CAMUNDA_AUTH_STRATEGY: 'NONE',
            CAMUNDA_WORKER_TRANSPORT: 'auto',
            CAMUNDA_MTLS_CERT_PATH: path.join(dir, files.cert),
            CAMUNDA_MTLS_KEY_PATH: path.join(dir, files.key),
            CAMUNDA_MTLS_CA_PATH: path.join(dir, files.ca),
          } as any,
        });
        const before = falconSelectionKey(c as any);
        c.configure({});
        expect(falconSelectionKey(c as any)).toBe(before);
        fs.writeFileSync(path.join(dir, files[which]), `v2-${files[which]}`);
        c.configure({});
        expect(falconSelectionKey(c as any)).not.toBe(before);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  it('auto: a reconfigure during the ws check abandons the selection before the topology probe', async () => {
    let release!: () => void;
    const gate = new Promise<void>((ok) => (release = ok));
    _setWsImporter(async () => {
      await gate;
      return { WebSocket: FakeWebSocket };
    });
    const c = client('auto');
    const sel = selectWorkerTransport(c as any);
    await new Promise((r) => setTimeout(r, 0));
    c.configure({
      config: { CAMUNDA_REST_ADDRESS: 'https://other:8443', CAMUNDA_MTLS_CERT: 'other' } as any,
    });
    const calls = vi.fn();
    (c as any)._fetch = calls;
    release();
    expect((await sel).kind).toBe('rest');
    expect(calls).not.toHaveBeenCalled();
    expect(FakeWebSocket.instances).toHaveLength(0);
    closeFalconTransport(c as any);
  });
});
