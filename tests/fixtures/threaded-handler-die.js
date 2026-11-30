/**
 * Test fixture: kills its worker thread when `variables.die` is set, otherwise completes.
 */
const handler = async (job, _client) => {
  if (job.variables?.die) process.exit(3);
  return job.complete({ jobKey: job.jobKey });
};
export default handler;
