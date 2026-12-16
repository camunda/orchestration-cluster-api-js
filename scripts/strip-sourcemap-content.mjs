#!/usr/bin/env node
// Strip `sourcesContent` from every sourcemap under dist/ (issue #146).
//
// tsup/esbuild embed a full copy of the original TypeScript source in every
// `.map` file, once per entry point and per format. In 11.0.0-alpha.46 that was
// 16.8 MB of the 37.3 MB unpacked package. Consumers do not need it: the shipped
// JS is unminified, and `mappings` + `sources` alone keep file:line stack traces
// (node --enable-source-maps) and debugger stepping working.
//
// Usage: node scripts/strip-sourcemap-content.mjs [dir]   (default: dist)
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Recursively strip sourcesContent from all *.map files. Returns bytes saved. */
export function stripSourcemapContent(dir) {
  let saved = 0;
  let files = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) {
      const r = stripSourcemapContent(p);
      saved += r.saved;
      files += r.files;
    } else if (entry.name.endsWith('.map')) {
      const before = readFileSync(p, 'utf8');
      const map = JSON.parse(before);
      if (!('sourcesContent' in map)) continue;
      delete map.sourcesContent;
      const after = JSON.stringify(map);
      writeFileSync(p, after);
      saved += Buffer.byteLength(before) - Buffer.byteLength(after);
      files++;
    }
  }
  return { saved, files };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = resolve(process.argv[2] ?? 'dist');
  const { saved, files } = stripSourcemapContent(dir);
  console.log(
    `[strip-sourcemap-content] stripped ${files} map(s), saved ${(saved / 1e6).toFixed(2)} MB`
  );
}
