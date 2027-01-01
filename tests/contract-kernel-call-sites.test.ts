import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// A green trace replay proves the ported kernel, not the SDK: a machine the runtime never calls
// passes its replay too. This guard fails when a kernel decision loses its last runtime call.
const RUNTIME = join(__dirname, '../src/runtime');
const KERNEL = 'contractKernel.ts';

const MACHINES: Record<string, string[]> = {
  poll: ['makePoll', 'pollStep', 'shouldRepoll'],
  lease: ['maySettle', 'settle', 'expireLease'],
  handler: ['decideHandler', 'failRetries'],
  initiation: [
    'makeInitiationLimiter',
    'initiationAcquire',
    'initiationRelease',
    'initiationStep',
    'routeOutcome',
  ],
  settle: ['settleStep', 'mayRetry', 'mayReleaseSlot', 'countsAsCompleted'],
  slots: ['reserveSlots', 'releaseSlots', 'markStopped', 'isDrained'],
  rpc_gate: ['usesBackpressureGate', 'admitsRpc'],
  falcon_link: ['linkStep', 'mapFrame', 'settleOnLinkLoss', 'restResendSafe'],
};

/** Kernel functions called through an import from the kernel, per runtime file. */
function kernelCalls(file: string): string[] {
  const src = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const imported = new Map<string, string>();
  const called: string[] = [];
  const visit = (n: ts.Node): void => {
    if (
      ts.isImportDeclaration(n) &&
      /\/contractKernel$/.test((n.moduleSpecifier as ts.StringLiteral).text)
    ) {
      const named = n.importClause?.namedBindings;
      if (named && ts.isNamedImports(named))
        for (const e of named.elements) imported.set(e.name.text, (e.propertyName ?? e.name).text);
    }
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
      const kernelName = imported.get(n.expression.text);
      if (kernelName) called.push(kernelName);
    }
    ts.forEachChild(n, visit);
  };
  visit(src);
  return called;
}

const sites = new Map<string, string[]>();
for (const f of readdirSync(RUNTIME, { recursive: true, encoding: 'utf8' })) {
  if (!f.endsWith('.ts') || f.endsWith(KERNEL)) continue;
  for (const name of kernelCalls(join(RUNTIME, f)))
    sites.set(name, [...(sites.get(name) ?? []), relative(RUNTIME, join(RUNTIME, f))]);
}

describe('every kernel machine drives the runtime', () => {
  for (const [machine, names] of Object.entries(MACHINES)) {
    it.each(names)(`${machine}: %s has a runtime call site`, (name) => {
      expect(sites.get(name) ?? []).not.toEqual([]);
    });
  }
});
