/**
 * Test fixture (#791): starts an un-awaited direct terminal call (the main-thread stub gates
 * it), optionally after a queued helper call, then throws. The thread must report the error
 * and become reusable without waiting for the gated HTTP response.
 */
const handler = async (job, client) => {
  if (job.variables?.helper) {
    void client.publishMessage({ name: 'm', correlationKey: String(job.jobKey) });
  }
  void client.completeJob({ jobKey: job.jobKey, variables: {} });
  throw new Error('handler boom');
};
export default handler;
