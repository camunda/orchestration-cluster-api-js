import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/runtime/contractKernel', async (original) => {
  const k = await original<typeof import('../src/runtime/contractKernel')>();
  return { ...k, admitsRpc: vi.fn(k.admitsRpc) };
});

import { admitsRpc } from '../src/runtime/contractKernel';
import { WorkerActivation } from '../src/runtime/workerActivation';

describe('WorkerActivation.admits', () => {
  it.each(['activate', 'complete', 'fail', 'throw'] as const)(
    '%s is decided by the kernel',
    (rpc) => {
      const a = new WorkerActivation({ capacity: 4, observeOnly: false });
      vi.mocked(admitsRpc).mockClear();
      expect(a.admits(rpc, 1_000)).toBe(rpc !== 'activate');
      expect(admitsRpc).toHaveBeenCalledWith(expect.anything(), rpc, 1_000);
    }
  );
});
