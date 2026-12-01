import { describe, expect, it } from 'vitest';
import { redactSecrets } from '../src/runtime/secretRedaction';

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const esc = (s: string) => JSON.stringify(s).slice(1, -1);

describe('redaction: escaped base64 and nested escape variants', () => {
  it('redacts a Basic credential whose base64 "/" is JSON-escaped (\\/ and \\u002f)', () => {
    const enc = b64('id:secret???'); // contains '/'
    expect(enc).toContain('/');
    for (const v of [enc.split('/').join('\\/'), enc.split('/').join('\\u002F')]) {
      const out = redactSecrets(`{"h":"Basic ${v}"}`, ['secret???'], [['id', 'secret???']]);
      expect(out).not.toContain(v);
      expect(out).not.toContain(enc.split('/')[0]);
    }
  });
  it('redacts a standalone base64 secret with escaped "/"', () => {
    const enc = b64('secret???');
    const v = enc.split('/').join('\\/');
    const out = redactSecrets(`x ${v} y`, ['secret???']);
    expect(out).not.toContain(v);
  });
  it('redacts nested-escaped unicode and slash forms at every depth', () => {
    for (const secret of ['ü€', 'a/b-secret', 'q"\\z']) {
      let layer = secret
        .split('')
        .map((c) => (c === '/' ? '\\/' : `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`))
        .join('');
      for (let d = 0; d < 4; d++) {
        const out = redactSecrets(`pre ${layer} post`, [secret]);
        expect(out, `depth ${d} ${layer}`).toBe('pre [REDACTED] post');
        layer = esc(layer);
      }
    }
  });
});
