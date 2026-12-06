// CamundaSupportLogger implementation (Node) + Noop fallback for browser builds.
// Mirrors logic from related SDK example while adapting to existing unified configuration & redaction.
// Tree-shakable: Node-only modules imported dynamically and guarded by process/version detection.

import { packageVersion } from '../runtime/version';
import { type EnvVarKey, isSecret, SCHEMA } from './configSchema';
import { isSecretLike, type Secret } from './secret';
import type { CamundaConfig } from './unifiedConfiguration';
import { node } from '#platform';

export interface SupportLogger {
  log(message: string | number | boolean | object, addTimestamp?: boolean): void;
}

export class NoopSupportLogger implements SupportLogger {
  log(_message: any, _addTimestamp = true): void {
    /* no-op */
  }
}

// Circular-safe JSON stringify borrowed pattern (simplified)
function safeStringifyReplacer(seen: WeakSet<object>) {
  return (_: string, value: any) => {
    if (value && typeof value?.toJSON === 'function') {
      try {
        value = value.toJSON();
      } catch {
        /* ignore */
      }
    }
    if (!(value !== null && typeof value === 'object')) return value;
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    const out: any = Array.isArray(value) ? [] : {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = safeStringifyReplacer(seen)(k, v);
    }
    seen.delete(value);
    return out;
  };
}
function safeStringify(obj: any, indentation = 2) {
  try {
    return JSON.stringify(obj, safeStringifyReplacer(new WeakSet()), indentation);
  } catch (e) {
    return `"[StringifyFailed ${(e as any)?.message || 'error'}]"`;
  }
}

// Sensitive key elision. `configSchema.ts` is the canonical registry of which keys hold a
// credential, so the decision is derived from it rather than from a second hand-maintained
// list here: a list that diverges from the schema silently stops redacting a key the schema
// knows is secret (that is how the inline mTLS private key reached this file in cleartext).
function isSecretKey(key: string): boolean {
  // `__raw` is schema-keyed, but stay defensive: an unknown key is simply not a known secret.
  if (!Object.hasOwn(SCHEMA, key)) return false;
  return isSecret(key as EnvVarKey);
}

function obscureSensitiveInfo(raw: Record<string, string | Secret | undefined>) {
  const redacted: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(raw)) {
    // The support log is written to disk to be sent to Camunda Technical Support, so no
    // fragment of a credential belongs in it. Secret keys hold a `Secret` (never revealed
    // here); a plain string under a secret key is masked defensively.
    if (v && (isSecretKey(k) || isSecretLike(v))) redacted[k] = '[REDACTED]';
    else redacted[k] = typeof v === 'string' ? v : undefined;
  }
  return redacted;
}

export class CamundaSupportLogger implements SupportLogger {
  private enabled: boolean;
  private filepath: string;

  constructor(config: CamundaConfig, opts: { emitPreamble?: boolean } = {}) {
    const enabled = !!config.supportLog?.enabled;
    this.enabled = enabled;
    this.filepath =
      config.supportLog?.filePath ||
      (node && typeof process !== 'undefined'
        ? node.path.join(process.cwd(), 'camunda-support.log')
        : 'camunda-support.log');
    if (!this.enabled || !isNode() || !node) return;
    const { fs } = node;
    if (fs.existsSync(this.filepath)) {
      // ensure uniqueness; append numeric suffix, with upper bound to avoid infinite loop
      let n = 1;
      const base = this.filepath;
      const MAX_SUFFIX = 1000;
      while (fs.existsSync(this.filepath) && n < MAX_SUFFIX) {
        this.filepath = `${base}-${n++}`;
      }
      if (fs.existsSync(this.filepath)) {
        throw new Error(
          `Unable to find unique support log filename after ${MAX_SUFFIX} attempts. ` +
            `Please clean up old log files or specify a different filePath in supportLog config.`
        );
      }
    }
    // Emit preamble immediately for the built-in logger (maintains existing behavior) unless the
    // owner routes it through its own redacting sink instead (`emitPreamble: false`).
    if (opts.emitPreamble !== false) writeSupportLogPreamble(this, config);
  }

  log(message: string | number | boolean | object, addTimestamp = true): void {
    if (!this.enabled || !isNode() || !node) return;
    const { fs } = node;
    const msg = typeof message === 'object' ? safeStringify(message) : String(message);
    // biome-ignore lint/plugin: support-log timestamp: must be real wall-clock so the bundle correlates with external logs
    const line = addTimestamp ? `[${new Date().toISOString()}]: ${msg}\n` : `${msg}\n`;
    try {
      fs.appendFileSync(this.filepath, line);
    } catch (err) {
      // Last resort: console.error to surface inability to write

      console.error(`Failed to write support log to ${this.filepath}:`, err);
    }
  }
}

function isNode(): boolean {
  return typeof process !== 'undefined' && !!process.versions?.node;
}

export function createSupportLogger(
  config: CamundaConfig,
  injected?: SupportLogger,
  opts: { emitPreamble?: boolean } = {}
): SupportLogger {
  if (injected) return injected;
  if (!isNode()) return new NoopSupportLogger();
  if (!config.supportLog?.enabled) return new NoopSupportLogger();
  return new CamundaSupportLogger(config, opts);
}

// Reusable preamble emission allowing custom injected loggers to receive the standard header & config dump.
// Guarded to run only once per logger instance.
export function writeSupportLogPreamble(
  logger: SupportLogger,
  config: CamundaConfig,
  /** Object that carries the once-only marker (the underlying logger when `logger` is a delegating sink). */
  markerTarget: object = logger
) {
  const anyLogger = markerTarget;
  if ((anyLogger as any).__preambleEmitted) return;
  (anyLogger as any).__preambleEmitted = true;
  try {
    logger.log('********************************************************', false);
    logger.log(
      'Camunda Support Debugging log. Supply this to Camunda Technical Support to assist in troubleshooting issues',
      false
    );
    logger.log('* https://camunda.com/services/camunda-success/', false);
    logger.log('* https://github.com/camunda/orchestration-cluster-api-js/issues', false);
    logger.log(
      '**WARNING**: This log may contain sensitive secrets. Review before sharing publicly.',
      false
    );
    logger.log('********************************************************', false);
    logger.log(
      `CamundaSupportLogger active. Target path: ${config.supportLog?.filePath || 'camunda-support.log'}`
    );
    logger.log(`Camunda SDK version: ${packageVersion}`, false);
    try {
      // Throw into the surrounding catch when Node built-ins are unavailable (browser).
      if (!node) throw new Error('node:os unavailable');
      const { os } = node;
      const osInfo = {
        platform: os.platform(),
        release: os.release(),
        type: os.type(),
        arch: os.arch(),
        version: os.version?.(),
        hostname: os.hostname(),
        totalmem: os.totalmem(),
        freemem: os.freemem(),
        cpus: os.cpus().length,
        uptime: os.uptime(),
      };
      logger.log(`/** OS Information */\n${safeStringify(osInfo)}\n`, false);
    } catch {
      /* ignore */
    }
    const raw = config.__raw || {};
    const obscured = obscureSensitiveInfo(raw);
    logger.log(`/** Configuration */\n${safeStringify(obscured)}\n`, false);
  } catch {
    /* swallow */
  }
}
