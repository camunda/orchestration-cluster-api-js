/**
 * Test fixture: issues a client call (the main-thread test stub never answers it, so the
 * dispatch stays in flight), then optionally kills its own thread:
 * - `variables.uncaught`: an uncaught exception in the thread (worker 'error' event)
 * - `variables.exit`: the thread exits (worker 'exit' event)
 */
const handler = async (job, client) => {
  const call = client.publishMessage({ name: 'm', correlationKey: String(job.jobKey) });
  if (job.variables?.uncaught) {
    setImmediate(() => {
      throw new Error('thread boom');
    });
  }
  if (job.variables?.exit) setImmediate(() => process.exit(4));
  await call;
  return job.complete({});
};
export default handler;
