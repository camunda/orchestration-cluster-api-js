#!/usr/bin/env tsx
/**
 * Generates Markdown documentation for configuration derived from SCHEMA.
 * Output: docs/CONFIG_REFERENCE.md
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { SCHEMA } from '../src/runtime/configSchema';

function escapeCell(v: any): string {
  if (v === undefined || v === null) return '—';
  // Escape backslashes first, so an existing `\` cannot neutralise the pipe escape.
  return String(v).replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
}

// Backslash escapes are literal inside code spans, so `escapeCell` would
// double them. A value containing a pipe or backtick becomes HTML <code>.
// Markdown still parses the content between the tags, so every ASCII
// punctuation character is written as a numeric character reference, which
// neither the table parser nor inline Markdown reinterprets.
function codeCell(v: unknown): string {
  const s = String(v);
  if (!/[|`]/.test(s)) return `\`${s}\``;
  const html = s.replace(/[!-/:-@[-`{-~]/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<code>${html}</code>`;
}

function table(): string {
  const header = '| Key | Type | Default | Requirement | Flags | Description |';
  const separator = '|-----|------|---------|-------------|-------|-------------|';
  const rows = Object.entries(SCHEMA)
    // Experimental settings for internal testing are left out of the user-facing reference.
    .filter(([, raw]) => !(raw as any).internal)
    .map(([key, raw]) => {
      const entry: any = raw;
      const type =
        entry.type === 'enum' ? `enum(${(entry.choices || []).join(' | ')})` : entry.type;
      const def = entry.default !== undefined ? codeCell(entry.default) : '—';
      const req = entry.requiredWhen
        ? `When ${entry.requiredWhen.key}=${entry.requiredWhen.equals}`
        : entry.default === undefined
          ? 'No default'
          : 'Optional';
      const flags: string[] = [];
      if (entry.secret) flags.push('secret');
      const flagStr = flags.join(',');
      const desc = entry.doc || entry.desc || '—';
      return `| \`${key}\` | ${escapeCell(type)} | ${def} | ${escapeCell(req)} | ${escapeCell(flagStr)} | ${escapeCell(desc)} |`;
    })
    .join('\n');
  return `${header}\n${separator}\n${rows}`;
}

function main() {
  const md = ['# Configuration Reference', '', table(), ''].join('\n');
  mkdirSync('documentation', { recursive: true });
  writeFileSync('documentation/CONFIG_REFERENCE.md', md);
  console.log('Generated documentation/CONFIG_REFERENCE.md');
}

main();
