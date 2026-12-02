import { afterEach, describe, it, expect, vi } from 'vitest';
import { PPEEngine } from '../../src/engine/PPEEngine.js';
import type { CalculationModel } from '../../src/types/model.js';
import { makeRule, makeInput, InMemorySnapshotAdapter } from '../helpers.js';

// 9M1 R43: `calculate` has no timeout of its own; with `timeout.pipeline`, the engine checks the
// elapsed time after each plugin call returns and rejects past the deadline.

afterEach(() => {
  vi.useRealTimers();
});

const slowModel: CalculationModel = {
  name: 'slow',
  version: '1.0.0',
  validateParams: () => ({ valid: true }),
  calculate: () => {
    vi.advanceTimersByTime(60);
    return 5;
  },
};

const build = (timeout: { pipeline?: number; dsl?: number }, adapter: InMemorySnapshotAdapter) => {
  const onError = vi.fn();
  const engine = new PPEEngine({
    plugins: [
      {
        name: 'h',
        version: '1.0.0',
        onInit: (c: { modelRegistry: { register(m: unknown): void } }) =>
          c.modelRegistry.register(slowModel),
        onError,
      } as never,
    ],
    dsls: [],
    strict: false,
    timeout,
    snapshot: adapter,
  });
  return { engine, onError };
};

describe('R43: slow models and the pipeline deadline', () => {
  it('a model that runs past timeout.pipeline rejects PipelineTimeoutError, nothing is saved, onError is told', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    const adapter = new InMemorySnapshotAdapter();
    const { engine, onError } = build({ pipeline: 50, dsl: 10 }, adapter);
    const error = await engine
      .evaluate([makeRule({ id: 'R1', model: 'slow' })], makeInput())
      .catch((x: unknown) => x);
    expect(error).toMatchObject({ name: 'PipelineTimeoutError' });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(await adapter.exists('test-request-001')).toBe(false);
  });

  it('without timeout.pipeline the same model applies 5, and timeout.dsl is not applied to calculate', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    const adapter = new InMemorySnapshotAdapter();
    const { engine } = build({ dsl: 10 }, adapter);
    const result = await engine.evaluate([makeRule({ id: 'R1', model: 'slow' })], makeInput());
    expect(result.value).toBe(5);
    expect(result.pendingRules).toEqual([]);
  });
});
