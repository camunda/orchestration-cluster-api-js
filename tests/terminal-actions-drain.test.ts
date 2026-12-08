import { describe, expect, it } from 'vitest';
import { runTerminalAction, terminalActionsSettled } from '../src/runtime/jobActions';

describe('terminalActionsSettled drains the whole ledger', () => {
  it('waits for an action queued after the wait began', async () => {
    const job = {};
    let releaseFirst!: () => void;
    const err = Object.assign(new Error('bad request'), { status: 400 });
    const first = runTerminalAction(
      job,
      'fail' as any,
      () =>
        new Promise<void>((_r, j) => {
          releaseFirst = () => j(err);
        })
    );
    let secondDone = false;
    const settled = terminalActionsSettled(job).then(() => secondDone);
    // A later action queued while the drain is already waiting on the first.
    const second = runTerminalAction(job, 'complete' as any, async () => {
      await new Promise((r) => setTimeout(r, 5));
      secondDone = true;
      throw err;
    });
    second.catch(() => {});
    await new Promise((r) => setTimeout(r, 0));
    releaseFirst();
    await first.catch(() => {});
    expect(await settled).toBe(true);
  });
});
