/*
 * Guards the publish job of the release workflow, which releases the commit CI tested
 * without committing to the branch (tag-only releases, camunda/sdk-infra#157). Its
 * "Stamp version & build" step must
 *
 *   1. stamp the version before building, so src/runtime/version.ts (written by the
 *      build's version:sync) carries the released version;
 *   2. check the API reports against the declarations it publishes
 *      (build → build:types → api:check); and
 *   3. never refresh the spec or the reports (`bundle:spec`, `api:update`): the
 *      release must be exactly the committed inputs. Upstream changes arrive through
 *      the Spec sync PR.
 *
 * And nothing in the workflow may push to the branch.
 *
 * It asserts the relative ORDER of the commands, so reordering or dropping any of
 * them fails the test.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const RELEASE_YML = path.resolve(__dirname, '..', '.github', 'workflows', 'release.yml');
const doc = fs.readFileSync(RELEASE_YML, 'utf8');

/** Command lines (npm run / npm version) of the publish job's stamp step, in order. */
function stampStepCommands(): string[] {
  const step = doc.match(/- name: Stamp version & build\n(?:.*\n)*? {8}run: \|([\s\S]*?)\n {6}\S/);
  if (!step) throw new Error('could not locate the "Stamp version & build" step');
  return step[1]
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('npm '));
}

describe('release workflow publish step', () => {
  it('stamps the version, builds, then checks the API reports against that build', () => {
    const commands = stampStepCommands();
    const at = (prefix: string) => {
      const i = commands.findIndex((c) => c.startsWith(prefix));
      expect(i, `expected the stamp step to run \`${prefix}\``).toBeGreaterThanOrEqual(0);
      return i;
    };
    const stamp = at('npm version ');
    const build = at('npm run build');
    const buildTypes = at('npm run build:types');
    const check = at('npm run api:check');
    expect(stamp).toBeLessThan(build);
    expect(build).toBeLessThan(buildTypes);
    expect(buildTypes).toBeLessThan(check);
  });

  it('neither refreshes the spec nor rewrites the API reports', () => {
    const commands = stampStepCommands();
    expect(commands.filter((c) => /bundle:spec|api:update/.test(c))).toEqual([]);
  });

  it('never pushes to the branch', () => {
    const code = doc
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .join('\n');
    expect(code).not.toMatch(/git push/);
  });
});
