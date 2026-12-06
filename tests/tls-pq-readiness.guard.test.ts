// Guard for issue #835 (post-quantum TLS readiness).
//
// On Node builds bundling OpenSSL 3.5+ (Node 22.20+, 24.5+) the default TLS key-exchange group list offers the
// hybrid X25519MLKEM768. SDK code must never pin key-exchange groups, curves,
// cipher suites, signature algorithms or TLS versions: doing so silently
// disables the hybrid. Users may still pass their own fetch / agent / TLS config
// (documented in the README "Post-quantum TLS" section).
//
// This test scans all hand-written SDK source (src/, excluding generated code)
// for TLS options that pin these parameters. The detector is itself tested
// against positive/negative fixtures so the guard can't silently go blind.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC = join(ROOT, 'src');

// TLS options (Node tls / https / undici connect) and OpenSSL-level knobs that
// pin the handshake's key-exchange group, cipher suites or protocol versions.
const PINNING_OPTIONS = [
  'ecdhCurve',
  'groups',
  'ciphers',
  'cipherSuites',
  'sigalgs',
  'secureProtocol',
  'minVersion',
  'maxVersion',
  'honorCipherOrder',
  'secureOptions',
  'privateKeyEngine',
];
const OPTION_RE = new RegExp(
  `(?:^|[\\s{,(.'"[])(${PINNING_OPTIONS.join('|')})['"]?\\]?\\s*[:=]`,
  'm'
);
const OTHER_RE = [
  /tls\.DEFAULT_(?:ECDH_CURVE|CIPHERS|MIN_VERSION|MAX_VERSION)\s*=/,
  /--tls-(?:cipher-list|min-v|max-v)/,
  /setDefaultCipherSuites|setEcdhCurve/,
];

function findTlsPinning(code: string): string[] {
  const hits: string[] = [];
  code.split('\n').forEach((line, i) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*')) return;
    const m = OPTION_RE.exec(line);
    if (m) hits.push(`${i + 1}: ${m[1]}`);
    for (const re of OTHER_RE) if (re.test(line)) hits.push(`${i + 1}: ${trimmed}`);
  });
  return hits;
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (relative(SRC, p) === 'gen') continue; // generated from the OpenAPI spec
      out.push(...walk(p));
    } else if (/\.(?:[cm]?ts|[cm]?js)$/.test(name)) out.push(p);
  }
  return out;
}

describe('post-quantum TLS readiness (#835)', () => {
  it('detector flags pinned groups, curves, ciphers and versions', () => {
    for (const code of [
      'new https.Agent({ ecdhCurve: "X25519" })',
      'const o = { ciphers: "ECDHE-RSA-AES128-GCM-SHA256" };',
      'tls.connect({ minVersion: "TLSv1.2", host })',
      "agent({ 'maxVersion': 'TLSv1.2' })",
      'opts.groups = "X25519:P-256";',
      'tls.DEFAULT_ECDH_CURVE = "prime256v1";',
      'new Agent({ connect: { sigalgs: "ecdsa_secp256r1_sha256" } })',
      'material["ecdhCurve"] = "X25519";',
      "material['ciphers'] = 'HIGH';",
      'new https.Agent({ ["ecdhCurve"]: "X25519" })',
    ]) {
      expect(findTlsPinning(code), code).not.toHaveLength(0);
    }
  });

  it('detector ignores unrelated code and comments', () => {
    for (const code of [
      'new https.Agent({ cert, key, ca, passphrase })',
      '// never set ecdhCurve: it disables X25519MLKEM768',
      'const groupsByKey = new Map();',
      'const minVersionLabel = "x";',
      'const v = arr[groups];',
    ]) {
      expect(findTlsPinning(code), code).toHaveLength(0);
    }
  });

  it('SDK source does not pin TLS key-exchange groups, ciphers or versions', () => {
    const files = walk(SRC);
    expect(files.length).toBeGreaterThan(20);
    const violations: string[] = [];
    for (const f of files) {
      for (const hit of findTlsPinning(readFileSync(f, 'utf8'))) {
        violations.push(`${relative(ROOT, f)}:${hit}`);
      }
    }
    expect(violations, 'TLS pinning disables the PQ hybrid key exchange').toEqual([]);
  });
});
