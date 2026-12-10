import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';
import { CamundaAuthErrorCode } from '../src/runtime/auth';

/**
 * A failed credential lookup must fail the request. Sending it without credentials
 * turns every token problem (wrong OAuth URL, unreachable or failing token endpoint)
 * into an HTTP 401 from the cluster, which reads as "wrong credentials".
 */
describe('credential lookup failure', () => {
  let cluster: http.Server;
  let tokenEndpoint: http.Server;
  let silentTokenEndpoint: http.Server;
  let clusterUrl: string;
  let tokenUrl: string;
  let silentTokenUrl: string;
  let closedPortUrl: string;
  const clusterRequests: string[] = [];

  function listen(server: http.Server) {
    return new Promise<string>((resolve) =>
      server.listen(0, '127.0.0.1', () =>
        resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
      )
    );
  }

  beforeAll(async () => {
    cluster = http.createServer((req, res) => {
      clusterRequests.push(req.url ?? '');
      res.statusCode = 401;
      res.end();
    });
    tokenEndpoint = http.createServer((_req, res) => {
      res.statusCode = 401;
      res.end('{"error":"unauthorized_client"}');
    });
    // accepts the request, never answers: the token request runs into its timeout
    silentTokenEndpoint = http.createServer(() => {});
    clusterUrl = `${await listen(cluster)}/v2`;
    tokenUrl = `${await listen(tokenEndpoint)}/oauth/token`;
    silentTokenUrl = `${await listen(silentTokenEndpoint)}/oauth/token`;

    const closed = http.createServer();
    closedPortUrl = `${await listen(closed)}/oauth/token`;
    await new Promise<void>((r) => closed.close(() => r()));
  });

  afterAll(async () => {
    await new Promise<void>((r) => cluster.close(() => r()));
    await new Promise<void>((r) => tokenEndpoint.close(() => r()));
    silentTokenEndpoint.closeAllConnections();
    await new Promise<void>((r) => silentTokenEndpoint.close(() => r()));
  });

  beforeEach(() => {
    clusterRequests.length = 0;
  });

  function createClient(oauthUrl: string) {
    return createCamundaClient({
      config: {
        CAMUNDA_REST_ADDRESS: clusterUrl,
        CAMUNDA_AUTH_STRATEGY: 'OAUTH',
        CAMUNDA_CLIENT_ID: 'client',
        CAMUNDA_CLIENT_SECRET: 'secret',
        CAMUNDA_OAUTH_URL: oauthUrl,
        CAMUNDA_TOKEN_AUDIENCE: 'zeebe',
        CAMUNDA_OAUTH_RETRY_MAX: 1,
        CAMUNDA_OAUTH_TIMEOUT_MS: 200,
        CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1,
      },
    });
  }

  for (const [description, url] of [
    ['an unreachable token endpoint', () => closedPortUrl],
    ['a token endpoint that rejects the request', () => tokenUrl],
    ['a token endpoint that does not answer in time', () => silentTokenUrl],
  ] as const) {
    it(`fails without sending the request for ${description}`, async () => {
      // given
      const camunda = createClient(url());

      // when
      const error = await camunda.getTopology().catch((e: unknown) => e);

      // then
      expect(error).toMatchObject({
        name: 'AuthSdkError',
        cause: { code: CamundaAuthErrorCode.TOKEN_FETCH_FAILED },
      });
      expect(clusterRequests).toEqual([]);
    });
  }
});
