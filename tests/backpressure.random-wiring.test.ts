import { describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';

// Every client-constructed component that draws jitter must use the client's random source,
// so a seeded/custom source makes all timing reproducible (incl. floor-backoff jitter).
describe('client random source wiring', () => {
  it('forwards the client random source to the backpressure manager', () => {
    const random = { next: () => 0.5 };
    const client: any = createCamundaClient({
      random,
      config: { CAMUNDA_REST_ADDRESS: 'http://localhost:8080' },
    } as any);
    expect(client._bp.random).toBe(random);
  });
});
