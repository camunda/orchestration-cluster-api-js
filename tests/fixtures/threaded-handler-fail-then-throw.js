/**
 * Test fixture: a threaded handler that fails the job, then throws (issue #753).
 */
const handler = async (job, _client) => {
  await job.fail({ errorMessage: 'handler-sent failure', retries: 0 });
  throw new Error('thrown after fail');
};
export default handler;
