import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { operations } from '../src/operations';
import * as SpecMetadataEntry from '../src/spec-metadata';
import {
  getComponentSchema,
  getOperationMetadata,
  getSchemaFields,
  hasOperationMetadata,
  resolveSchemaRef,
  type SpecJsonSchema,
  type SpecOperationCli,
  type SpecOperationId,
  specMetadata,
} from '../src/spec-metadata';
import * as SpecSchemasEntry from '../src/spec-schemas';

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

describe('spec metadata: component schemas and parameter docs', () => {
  it('resolves every request/response schema ref of every operation', () => {
    for (const op of specMetadata.operations) {
      for (const ref of [
        op.requestBodySchemaRef,
        op.successResponseSchemaRef,
        ...op.requestBodyUnionRefs.filter((r) => !r.startsWith('inline:')),
      ]) {
        if (ref) expect(getComponentSchema(ref), `${op.operationId}: ${ref}`).toBeDefined();
      }
    }
  });

  it('resolves every $ref inside every schema and parameter', () => {
    const refs: string[] = [];
    const walk = (n: unknown): void => {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) {
        n.forEach(walk);
        return;
      }
      const ref = (n as { $ref?: unknown }).$ref;
      if (typeof ref === 'string') refs.push(ref);
      Object.values(n).forEach(walk);
    };
    walk(specMetadata.schemas);
    for (const op of specMetadata.operations) walk(op.parameters);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) expect(getComponentSchema(ref), ref).toBeDefined();
  });

  it('resolves a search request body to its top-level fields, including inherited ones', () => {
    const op = getOperationMetadata('searchProcessInstances');
    const body = getSchemaFields(op.requestBodySchemaRef as string);
    expect(Object.keys(body.properties)).toEqual(
      expect.arrayContaining(['filter', 'sort', 'page'])
    );
    const result = getSchemaFields(op.successResponseSchemaRef as string);
    expect(Object.keys(result.properties)).toEqual(expect.arrayContaining(['items', 'page']));
    expect(resolveSchemaRef({ $ref: '#/components/schemas/NoSuchSchema' })).toBeUndefined();
  });

  it('documents every path and query parameter', () => {
    for (const op of specMetadata.operations) {
      expect(op.parameters.filter((p) => p.in === 'path').map((p) => p.name)).toEqual(
        op.pathParams
      );
      expect(op.parameters.filter((p) => p.in === 'query').map((p) => p.name)).toEqual(
        op.queryParams.map((q) => q.name)
      );
      for (const p of op.parameters) expect(p.schema, `${op.operationId}.${p.name}`).toBeDefined();
    }
    const verbose = getOperationMetadata('listHistoryBackups').parameters.find(
      (p) => p.name === 'verbose'
    );
    expect(verbose?.in).toBe('query');
    expect(verbose?.description).toBeTruthy();
    expect(verbose?.schema?.type).toBe('boolean');
  });
});

describe('spec metadata: getSchemaFields merge semantics', () => {
  it('unions required names across the schema and its allOf members, without duplicates', () => {
    const fields = getSchemaFields({
      required: ['a', 'b'],
      properties: { a: { type: 'string' }, b: { type: 'string' } },
      allOf: [
        { required: ['b', 'c'], properties: { c: { type: 'string' } } },
        { required: ['a', 'd'], properties: { d: { type: 'string' } } },
      ],
    });
    expect([...fields.required].sort()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('lets own properties win over inherited allOf properties, later members over earlier', () => {
    const fields = getSchemaFields({
      properties: { shared: { type: 'string', description: 'own' } },
      allOf: [
        { properties: { shared: { type: 'integer' }, inner: { description: 'first' } } },
        { properties: { inner: { description: 'second' } } },
      ],
    });
    expect(fields.properties.shared).toEqual({ type: 'string', description: 'own' });
    expect(fields.properties.inner?.description).toBe('second');
  });

  it('terminates on a cyclic allOf graph and still collects every member', () => {
    const a: {
      properties: Record<string, { type: string }>;
      required: string[];
      allOf: unknown[];
    } = {
      properties: { x: { type: 'string' } },
      required: ['x'],
      allOf: [],
    };
    const b = { properties: { y: { type: 'string' } }, required: ['y'], allOf: [a] };
    a.allOf.push(b, a);
    const fields = getSchemaFields(a as SpecJsonSchema);
    expect(Object.keys(fields.properties).sort()).toEqual(['x', 'y']);
    expect([...fields.required].sort()).toEqual(['x', 'y']);
  });

  it('re-applies a schema repeated in a later allOf branch (not a cycle)', () => {
    const base = { properties: { page: { description: 'base' } } };
    const fields = getSchemaFields({
      allOf: [base, { properties: { page: { description: 'override' } } }, base],
    });
    expect(fields.properties.page?.description).toBe('base');
  });

  it('returns no fields for an unresolvable or self-referencing $ref', () => {
    expect(getSchemaFields({ $ref: '#/components/schemas/__NoSuchSchema__' })).toEqual({
      properties: {},
      required: [],
    });
    expect(resolveSchemaRef({ $ref: '#/components/schemas/__NoSuchSchema__' })).toBeUndefined();
  });
});

describe('./spec-schemas entry point (split from ./spec-metadata, #975)', () => {
  it('re-exports the same schema functions from ./spec-metadata', () => {
    expect(SpecMetadataEntry.getComponentSchema).toBe(SpecSchemasEntry.getComponentSchema);
    expect(SpecMetadataEntry.resolveSchemaRef).toBe(SpecSchemasEntry.resolveSchemaRef);
    expect(SpecMetadataEntry.getSchemaFields).toBe(SpecSchemasEntry.getSchemaFields);
  });

  it('exports the component schemas, identical to specMetadata.schemas', () => {
    expect(SpecSchemasEntry.schemas).toBe(specMetadata.schemas);
    expect(SpecSchemasEntry.schemas).toEqual(bundled.schemas);
    const name = Object.keys(bundled.schemas)[0] as string;
    expect(SpecSchemasEntry.getComponentSchema(name)).toEqual(bundled.schemas[name]);
    expect(SpecSchemasEntry.getComponentSchema(`#/components/schemas/${name}`)).toEqual(
      bundled.schemas[name]
    );
  });

  it('keeps every ./spec-metadata export', () => {
    for (const name of [
      'specMetadata',
      'getOperationMetadata',
      'hasOperationMetadata',
      'getComponentSchema',
      'resolveSchemaRef',
      'getSchemaFields',
    ]) {
      expect(SpecMetadataEntry, name).toHaveProperty(name);
    }
  });

  it('operation lookups do not import the schemas module', () => {
    const src = fs.readFileSync(path.join(root, 'src/spec-metadata.ts'), 'utf8');
    const ops = fs.readFileSync(path.join(root, 'src/gen/specMetadataOperations.gen.ts'), 'utf8');
    expect(ops).not.toMatch(/^import .*specMetadataSchemas/m);
    expect(src).not.toMatch(/^import .*specMetadataSchemas/m);
    // The index of operations reads the schema-free module, not the combined object.
    expect(src).toMatch(/specMetadataWithoutSchemas\.operations/);
  });
});
