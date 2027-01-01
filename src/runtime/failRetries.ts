// The kernel's default retry count for a handler's own `fail`. Its own module, importing only
// the kernel, so the worker thread can load it without the SDK.
import { failRetries } from './contractKernel';

/** The activation's retries as the kernel takes them (absent counts as the last one). */
export function jobRetriesOf(raw: { retries?: unknown }): number {
  return typeof raw.retries === 'number' && Number.isFinite(raw.retries) ? raw.retries : 0;
}

/** Retries a failure asks for; -1 (the kernel's "not asked") when it names none. */
export function askedRetriesOf(retries: unknown): number {
  return typeof retries === 'number' && Number.isFinite(retries) ? retries : -1;
}

/**
 * A handler's own `fail` (or the options of the error it threw) with the retry count filled
 * in by the kernel: the count it asked for, else (omitted or null) the activation's retries
 * minus one. A count that is not a whole number ≥ 0 is left as it is, so request validation
 * (or the broker) rejects it rather than the SDK quietly sending another one.
 * @internal
 */
export function withFailRetries<T extends { retries?: unknown }>(
  body: T,
  raw: { retries?: unknown }
): T {
  const asked = body?.retries;
  if (asked != null && !(Number.isSafeInteger(asked) && (asked as number) >= 0)) return body;
  return { ...body, retries: failRetries(askedRetriesOf(body?.retries), jobRetriesOf(raw)) };
}
