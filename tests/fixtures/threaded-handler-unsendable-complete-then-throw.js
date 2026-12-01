/**
 * Test fixture: a threaded handler that completes with a payload that cannot be sent
 * (circular, or uncloneable), then throws (issue #753). Mode comes from job variables.
 */
const handler = async (job, _client) => {
  const variables = {};
  if (job.variables && job.variables.mode === 'function') variables.fn = () => 1;
  else variables.self = variables;
  await job.complete(variables);
  throw new Error('thrown after unsendable complete');
};
export default handler;
