import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { operations } from '../src/operations';
import {
  getOperationMetadata,
  hasOperationMetadata,
  type SpecOperationCli,
  type SpecOperationId,
  specMetadata,
} from '../src/spec-metadata';

const root = path.join(__dirname, '..');
const bundled = JSON.parse(
  fs.readFileSync(path.join(root, 'external-spec/bundled/spec-metadata.json'), 'utf8')
);

describe('spec metadata (./spec-metadata)', () => {
  it('is the bundler spec-metadata.json, verbatim', () => {
    expect(specMetadata).toEqual(bundled);
    expect(specMetadata.schemaVersion).toBe(bundled.schemaVersion);
    expect(specMetadata.specHash).toMatch(/^sha256:/);
  });

  it('has an accessor entry for every operation, equal to the bundler entry', () => {
    for (const op of bundled.operations) {
      expect(hasOperationMetadata(op.operationId)).toBe(true);
      expect(getOperationMetadata(op.operationId)).toEqual(op);
    }
    expect(hasOperationMetadata('noSuchOperation')).toBe(false);
    expect(() => getOperationMetadata('noSuchOperation' as SpecOperationId)).toThrow(/Unknown/);
  });

  it('covers every operation of ./operations', () => {
    for (const [key, meta] of Object.entries(operations)) {
      expect(hasOperationMetadata(meta.operationId), key).toBe(true);
      expect(getOperationMetadata(meta.operationId as SpecOperationId).path).toBe(meta.path);
    }
    expect(specMetadata.operations).toHaveLength(Object.keys(operations).length);
  });

  it('passes bundler fields through, including ones the SDK does not type', () => {
    const op = getOperationMetadata('searchProcessInstances');
    expect(op.summary).toBeTruthy();
    expect(op.vendorExtensions?.['x-added-in-version']).toBeTypeOf('string');
    for (const section of Object.keys(bundled)) expect(specMetadata).toHaveProperty(section);
  });

  it('types operation IDs so consumers narrow without casts', () => {
    expectTypeOf(
      getOperationMetadata('createProcessInstance').operationId
    ).toEqualTypeOf<'createProcessInstance'>();
    expectTypeOf<'createProcessInstance'>().toExtend<SpecOperationId>();
    expectTypeOf<'notAnOperation'>().not.toExtend<SpecOperationId>();
  });

  it('has cli command naming for every operation, typed by operation ID', () => {
    for (const op of specMetadata.operations) {
      const cli = getOperationMetadata(op.operationId).cli;
      expect(cli, op.operationId).not.toBeNull();
      if (!cli) continue;
      expect(typeof cli.resource, op.operationId).toBe('string');
      expect(cli.verb, op.operationId).toMatch(/\S/);
      expect(cli.command.length, op.operationId).toBeGreaterThan(0);
      expect(cli.command.at(-1), op.operationId).toBe(cli.verb);
      expect(Array.isArray(cli.aliases), op.operationId).toBe(true);
      expect(['public', 'operator'], op.operationId).toContain(cli.audience);
      expect(Array.isArray(cli.positional), op.operationId).toBe(true);
    }
    const cli = getOperationMetadata('getProcessInstance').cli;
    expectTypeOf(cli).toEqualTypeOf<SpecOperationCli | null>();
    expectTypeOf<SpecOperationCli['audience']>().toEqualTypeOf<'public' | 'operator'>();
    expect(cli?.command).toEqual(['process-instance', 'get']);
    expect(cli?.positional).toEqual(['processInstanceKey']);
  });

  it('./operations does not load the spec metadata', () => {
    const src = fs.readFileSync(path.join(root, 'src/operations.ts'), 'utf8');
    expect(src).not.toMatch(/specMetadata|spec-metadata/);
  });
});
