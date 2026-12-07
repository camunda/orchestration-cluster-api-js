/**
 * Test fixture: threaded handler whose terminal-command sequence is picked by the job's
 * `mode` variable (issue #753).
 * - bigint-complete-then-throw: complete with a BigInt payload (serializable), then throw
 * - invalid-fail-then-throw: fail with a request the main thread rejects, then throw
 * - unsendable-complete-then-fail: complete with a circular payload, then a valid fail
 */
const handler = async (job, _client) => {
  const mode = job.variables?.mode;
  if (mode === 'bigint-complete-then-throw') {
    await job.complete({ amount: 42n });
    throw new Error('thrown after bigint complete');
  }
  if (mode === 'invalid-fail-then-throw') {
    await job.fail({ errorMessage: 'x', retries: 0.5 });
    throw new Error('thrown after invalid fail');
  }
  if (mode === 'unsendable-complete-then-fail') {
    const variables = {};
    variables.self = variables;
    await job.complete(variables);
    await job.fail({ errorMessage: 'handler fail after unsendable complete', retries: 0 });
    return;
  }
  // #763: a command the main thread rejects unsent must not discard a later valid one.
  if (mode === 'invalid-fail-then-complete') {
    await job.fail({ errorMessage: 'x', retries: 0.5 });
    await job.complete({ done: true });
    return;
  }
  if (mode === 'invalid-fail-then-complete-then-throw') {
    await job.fail({ errorMessage: 'x', retries: 0.5 });
    await job.complete({ done: true });
    throw new Error('thrown after valid complete');
  }
  // Each terminal command is answered with HTTP 400 by the test: it was sent (rejected), so
  // no automatic failJob may follow the throw.
  if (mode === 'rejected-complete-then-throw') {
    await job.complete({ a: 1 }).catch(() => {});
    throw new Error('thrown after rejected complete');
  }
  if (mode === 'rejected-fail-then-throw') {
    await job.fail({ errorMessage: 'rejected fail', retries: 0 }).catch(() => {});
    throw new Error('thrown after rejected fail');
  }
  if (mode === 'rejected-error-then-throw') {
    await job.error({ errorCode: 'E', errorMessage: 'rejected error' }).catch(() => {});
    throw new Error('thrown after rejected error');
  }
  // A JobFailureError whose options cannot be structured-cloned (function value) must not
  // discard an already queued complete, nor block the automatic failure.
  if (mode === 'complete-then-throw-uncloneable-failure') {
    await job.complete({ done: true });
    throw uncloneableFailure('thrown after complete');
  }
  if (mode === 'throw-uncloneable-failure') {
    throw uncloneableFailure('uncloneable failure options');
  }
  // Populated failure options (class with a prototype toJSON) reach failJob as wire JSON.
  if (mode === 'throw-populated-failure') {
    throw populatedFailure('populated failure');
  }
  if (mode === 'invalid-fail-then-throw-populated-failure') {
    await job.fail({ errorMessage: 'x', retries: 0.5 });
    throw populatedFailure('populated after invalid fail');
  }
  throw new Error(`unknown mode ${mode}`);
};
function uncloneableFailure(message) {
  const err = new Error(message);
  err[Symbol.for('@camunda8/orchestration-cluster-api/JobFailureError')] = true;
  // Function + circular ref: fails both JSON serialization and structured clone,
  // so the retry-without-failOptions fallback is genuinely exercised.
  const variables = { fn: () => 1 };
  variables.self = variables;
  err.options = { retries: 0, variables };
  return err;
}
class Money {
  constructor(cents) {
    this.cents = cents;
  }
  toJSON() {
    return `${this.cents / 100} EUR`;
  }
}
function populatedFailure(message) {
  const err = new Error(message);
  err[Symbol.for('@camunda8/orchestration-cluster-api/JobFailureError')] = true;
  err.options = { retries: 2, retryBackOff: 5000, variables: { price: new Money(1250), n: 1n } };
  return err;
}
export default handler;
