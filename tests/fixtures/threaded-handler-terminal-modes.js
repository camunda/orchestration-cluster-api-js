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
  throw new Error(`unknown mode ${mode}`);
};
export default handler;
