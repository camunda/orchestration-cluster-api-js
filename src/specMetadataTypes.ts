/**
 * Types of the spec metadata published from
 * `@camunda8/orchestration-cluster-api/spec-metadata`: the `spec-metadata.json`
 * written by camunda-schema-bundler. Fields are documented as the bundler emits
 * them; every object also admits fields a newer bundler adds (passed through
 * unchanged), typed as `unknown`.
 *
 * @module
 */

/**
 * A JSON Schema object (OpenAPI 3 dialect), as emitted by camunda-schema-bundler.
 * Any `$ref` inside (`#/components/schemas/<Name>`) resolves against
 * {@link SpecMetadata.schemas}; resolve it with `resolveSchemaRef`.
 */
export interface SpecJsonSchema {
  readonly $ref?: string;
  readonly type?: string | readonly string[];
  readonly description?: string;
  readonly format?: string;
  readonly enum?: readonly unknown[];
  readonly default?: unknown;
  readonly example?: unknown;
  readonly required?: readonly string[];
  readonly properties?: { readonly [name: string]: SpecJsonSchema };
  readonly items?: SpecJsonSchema;
  readonly allOf?: readonly SpecJsonSchema[];
  readonly oneOf?: readonly SpecJsonSchema[];
  readonly anyOf?: readonly SpecJsonSchema[];
  readonly additionalProperties?: boolean | SpecJsonSchema;
  readonly [keyword: string]: unknown;
}

/** A query parameter of an operation. */
export interface SpecOperationQueryParam {
  readonly name: string;
  readonly required: boolean;
  /** Parameter description (bundler metadata schemaVersion 2.2.0+). */
  readonly description?: string;
  /** Parameter `example` (2.2.0+). */
  readonly example?: unknown;
  /** Parameter `examples` map (2.2.0+). */
  readonly examples?: { readonly [name: string]: unknown };
  /** Parameter schema (2.2.0+); `$ref`s resolve against {@link SpecMetadata.schemas}. */
  readonly schema?: SpecJsonSchema;
  readonly [field: string]: unknown;
}

/** A path or query parameter of an operation, with its docs (schemaVersion 2.2.0+). */
export interface SpecOperationParameter extends SpecOperationQueryParam {
  readonly in: 'path' | 'query';
}

/** CLI command naming of an operation (bundler metadata schemaVersion 2.1.0+). */
export interface SpecOperationCli {
  /**
   * Resource group: kebab case for operationId-derived names; for an `x-cli.command`
   * path of more than two words, the group words joined by single spaces. Empty
   * string for a one-word `x-cli.command`.
   */
  readonly resource: string;
  /** Leaf verb (the last word of the command path). */
  readonly verb: string;
  /** The exact command path: `x-cli.command` when set, else `[resource, verb]`. */
  readonly command: readonly string[];
  /** Further command paths from `x-cli.aliases`; empty when none. */
  readonly aliases: readonly (readonly string[])[];
  /** `'operator'` for operator/admin commands, else `'public'`. */
  readonly audience: 'public' | 'operator';
  /** Positional argument names, in order. */
  readonly positional: readonly string[];
  readonly [field: string]: unknown;
}

/** Metadata of one operation, as emitted by camunda-schema-bundler. */
export interface SpecOperationMetadata<Id extends string = string> {
  /** The operationId in the OpenAPI spec. */
  readonly operationId: Id;
  /**
   * Path template relative to the operation's effective OpenAPI server (not always the
   * REST base URL: e.g. `getClusterStatus` is served from the root server). To build a
   * request URL, use `buildOperationUrl` from `./operations`.
   */
  readonly path: string;
  /** Lower-case HTTP method. */
  readonly method: string;
  readonly tags: readonly string[];
  readonly summary?: string;
  readonly description?: string;
  readonly eventuallyConsistent: boolean;
  readonly hasRequestBody: boolean;
  readonly requestBodyUnion: boolean;
  /**
   * True when the operation has a request body and no path/query parameters. Says nothing
   * about encoding: see `requestBodyContentTypes`.
   */
  readonly bodyOnly: boolean;
  /** Names of the path parameters. */
  readonly pathParams: readonly string[];
  readonly queryParams: readonly SpecOperationQueryParam[];
  /**
   * Every path and query parameter, in spec order, with `description`, `example` and
   * `schema` (schemaVersion 2.2.0+).
   */
  readonly parameters: readonly SpecOperationParameter[];
  /** For union request bodies: the component schema names of the variants. */
  readonly requestBodyUnionRefs: readonly string[];
  readonly optionalTenantIdInBody: boolean;
  readonly optionalTenantIdInBodyVariants: readonly string[];
  readonly optionalTenantIdsInBody: boolean;
  /** Source YAML file of the operation, relative to the upstream spec directory. */
  readonly sourceFile: string;
  /** Content types of the request body; empty when there is none. */
  readonly requestBodyContentTypes: readonly string[];
  /** Component schema name of the request body, when it is a `$ref`. */
  readonly requestBodySchemaRef?: string;
  /** Component schema name of the JSON success response, when it is a `$ref`. */
  readonly successResponseSchemaRef?: string;
  /** HTTP status of the success response. */
  readonly successStatus?: number;
  /**
   * Every `x-*` key of the operation, e.g. `x-added-in-version` (the earliest
   * server version with the operation) and `x-scope` (`'cluster-wide'` for
   * operator/admin endpoints).
   */
  readonly vendorExtensions?: { readonly [key: string]: unknown };
  /**
   * CLI command naming, shared by c8ctl and d8ctl so both CLIs use identical
   * command names. `null` when the operation gets no CLI command
   * (`x-cli.exclude: true`).
   */
  readonly cli: SpecOperationCli | null;
  readonly [field: string]: unknown;
}

/** The spec metadata document emitted by camunda-schema-bundler. */
export interface SpecMetadata<Id extends string = string> {
  /** Version of the metadata format. */
  readonly schemaVersion: string;
  /** SHA-256 hash of the upstream spec the SDK was generated from. */
  readonly specHash: string;
  /** Every operation of the spec. */
  readonly operations: readonly SpecOperationMetadata<Id>[];
  /**
   * Every component schema of the spec, by name (schemaVersion 2.2.0+). Resolves
   * `requestBodySchemaRef`, `successResponseSchemaRef`, `requestBodyUnionRefs` and
   * every `$ref` inside a schema; recursion stays a `$ref`.
   */
  readonly schemas: { readonly [name: string]: SpecJsonSchema };
  /** Integrity counters. */
  readonly integrity?: { readonly [counter: string]: number };
  /**
   * Further sections (`semanticKeys`, `unions`, `arrays`, `eventuallyConsistentOps`,
   * `deprecatedEnumMembers`, `semanticProviders`, …), passed through as emitted.
   */
  readonly [section: string]: unknown;
}
