import { describe, expect, it } from 'vitest';
import { hydrateConfig } from '../src/runtime/unifiedConfiguration';

describe('restAddress /v2 normalization', () => {
  it('appends /v2 when missing', () => {
    const { config } = hydrateConfig({ env: { CAMUNDA_REST_ADDRESS: 'http://host:8080' } });
    expect(config.restAddress).toBe('http://host:8080/v2');
  });

  it('does not double-append when already ending with /v2', () => {
    const { config } = hydrateConfig({ env: { CAMUNDA_REST_ADDRESS: 'http://host:8080/v2' } });
    expect(config.restAddress).toBe('http://host:8080/v2');
  });

  it('normalizes when trailing slash after /v2', () => {
    const { config } = hydrateConfig({ env: { CAMUNDA_REST_ADDRESS: 'http://host:8080/v2/' } });
    expect(config.restAddress).toBe('http://host:8080/v2/');
  });
});

describe('CAMUNDA_REST_ADDRESS_EXACT (opt out of /v2 suffix)', () => {
  it('does not append /v2 when exact mode is enabled via env', () => {
    const { config } = hydrateConfig({
      env: {
        CAMUNDA_REST_ADDRESS: 'https://gateway.example/api',
        CAMUNDA_REST_ADDRESS_EXACT: 'true',
      },
    });
    expect(config.restAddress).toBe('https://gateway.example/api');
  });

  it('does not append /v2 when exact mode is enabled via config object', () => {
    const { config } = hydrateConfig({
      overrides: {
        CAMUNDA_REST_ADDRESS: 'https://gateway.example/api',
        CAMUNDA_REST_ADDRESS_EXACT: true,
      },
    });
    expect(config.restAddress).toBe('https://gateway.example/api');
  });

  it('strips a trailing slash in exact mode to avoid double-slash request paths', () => {
    const { config } = hydrateConfig({
      env: {
        CAMUNDA_REST_ADDRESS: 'https://gateway.example/api/',
        CAMUNDA_REST_ADDRESS_EXACT: 'true',
      },
    });
    expect(config.restAddress).toBe('https://gateway.example/api');
  });

  it('leaves an existing /v2 address untouched in exact mode', () => {
    const { config } = hydrateConfig({
      env: { CAMUNDA_REST_ADDRESS: 'http://host:8080/v2', CAMUNDA_REST_ADDRESS_EXACT: 'true' },
    });
    expect(config.restAddress).toBe('http://host:8080/v2');
  });

  it('still appends /v2 when exact mode is disabled (default)', () => {
    const { config } = hydrateConfig({
      env: { CAMUNDA_REST_ADDRESS: 'https://gateway.example/api' },
    });
    expect(config.restAddress).toBe('https://gateway.example/api/v2');
  });

  it('still appends /v2 when exact mode is explicitly false', () => {
    const { config } = hydrateConfig({
      env: {
        CAMUNDA_REST_ADDRESS: 'https://gateway.example/api',
        CAMUNDA_REST_ADDRESS_EXACT: 'false',
      },
    });
    expect(config.restAddress).toBe('https://gateway.example/api/v2');
  });
});

describe('CAMUNDA_REST_ADDRESS trailing-slash trimming', () => {
  it('strips several trailing slashes in both modes', () => {
    expect(
      hydrateConfig({ env: { CAMUNDA_REST_ADDRESS: 'https://gateway.example/api///' } }).config
        .restAddress
    ).toBe('https://gateway.example/api/v2');
    expect(
      hydrateConfig({
        env: {
          CAMUNDA_REST_ADDRESS: 'https://gateway.example/api///',
          CAMUNDA_REST_ADDRESS_EXACT: 'true',
        },
      }).config.restAddress
    ).toBe('https://gateway.example/api');
  });

  // Code scanning alerts #28/#29 (js/polynomial-redos): a long run of '/' that is not at
  // the end made the trailing-slash regex backtrack quadratically.
  it('trims in linear time on a long run of slashes that is not trailing', () => {
    const address = `https://gateway.example/${'/'.repeat(100_000)}x`;
    const start = performance.now();
    const exact = hydrateConfig({
      env: { CAMUNDA_REST_ADDRESS: address, CAMUNDA_REST_ADDRESS_EXACT: 'true' },
    }).config.restAddress;
    hydrateConfig({ env: { CAMUNDA_REST_ADDRESS: address } });
    // Correctness: interior slashes are not trailing, so nothing is trimmed.
    expect(exact).toBe(address);
    // Safety net, not a correctness signal: the old quadratic regex takes seconds or more on
    // 100k slashes, while the linear helper takes ~1ms, so this generous bound separates the
    // two even on a heavily loaded CI runner. Do not tighten it.
    expect(performance.now() - start).toBeLessThan(500);
  });
});
