import { describe, it, expect, vi } from 'vitest';
import { PPEEngine } from '../../src/engine/PPEEngine.js';
import type { PPEEngineConfig } from '../../src/engine/PPEEngine.js';
import { EngineLimitError } from '../../src/errors/EngineLimitError.js';
import { resolveLimits } from '../../src/limits.js';
import { EngineConfigError } from '../../src/errors/EngineConfigError.js';
import { DEFAULT_LIMITS } from '../../src/limits.js';
import type { PPEPlugin, PluginContext } from '../../src/types/plugin.js';
import { makeRule, makeInput, StubModel, InMemorySnapshotAdapter } from '../helpers.js';

/** A plugin that registers model M and records every hook call. */
function spyingPlugin(): PPEPlugin & { calls: string[] } {
  const calls: string[] = [];
  return {
    name: 'spy',
    version: '1.0.0',
    calls,
    onInit(context: PluginContext): void {
      context.modelRegistry.register(new StubModel('m', 10));
    },
    beforeEvaluate(input, rules) {
      calls.push('beforeEvaluate');
      return { input, rules };
    },
    afterEvaluate(_input, _result) {
      calls.push('afterEvaluate');
      return undefined;
    },
  };
}

const engineWith = (plugin: PPEPlugin, config: Partial<PPEEngineConfig> = {}): PPEEngine =>
  new PPEEngine({ plugins: [plugin], dsls: [], strict: false, ...config });

const failureOf = async (run: () => Promise<unknown>): Promise<unknown> =>
  run().then(
    () => undefined,
    (error: unknown) => error,
  );

const rules = (count: number) =>
  Array.from({ length: count }, (_, i) => makeRule({ id: `r${i}`, model: 'm' }));

const nested = (levels: number): Record<string, unknown> => {
  let value: Record<string, unknown> = { leaf: 1 };
  for (let i = 1; i < levels; i++) value = { a: value };
  return value;
};

describe('the bounds of an evaluation (EngineLimits)', () => {
  it('throws EngineLimitError for more rules than maxRules, before any hook, saving nothing', async () => {
    const plugin = spyingPlugin();
    const adapter = new InMemorySnapshotAdapter();
    const engine = engineWith(plugin, { limits: { maxRules: 3 }, snapshot: adapter });
    const error = await failureOf(() => engine.evaluate(rules(4), makeInput()));
    expect(error).toBeInstanceOf(EngineLimitError);
    expect(error).toMatchObject({
      code: 'ENGINE_LIMIT',
      limit: 'maxRules',
      max: 3,
      actual: 4,
      message: 'engine limit maxRules exceeded: 4 > 3',
    });
    expect(plugin.calls).toEqual([]);
    expect(await adapter.exists('test-request-001')).toBe(false);
  });

  it('accepts exactly maxRules rules', async () => {
    const plugin = spyingPlugin();
    const result = await engineWith(plugin, { limits: { maxRules: 3 } }).evaluate(
      rules(3),
      makeInput(),
    );
    expect(result.appliedRules).toHaveLength(3);
    expect(plugin.calls).toEqual(['beforeEvaluate', 'afterEvaluate']);
  });

  it('gives onError the limit error, as for any failed evaluation', async () => {
    const plugin = spyingPlugin();
    const onError = vi.fn();
    const engine = engineWith({ ...plugin, onError }, { limits: { maxRules: 1 } });
    await failureOf(() => engine.evaluate(rules(2), makeInput()));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(EngineLimitError);
  });

  it('holds the input to maxInputDepth (128 by default): 128 levels pass, 129 throw', async () => {
    expect(DEFAULT_LIMITS.maxInputDepth).toBe(128);
    const plugin = spyingPlugin();
    const engine = engineWith(plugin);
    await engine.evaluate(rules(1), makeInput({ data: nested(128), requestId: 'ok' }));
    const error = await failureOf(() =>
      engine.evaluate(rules(1), makeInput({ data: nested(129), requestId: 'too-deep' })),
    );
    expect(error).toBeInstanceOf(EngineLimitError);
    expect(error).toMatchObject({ limit: 'maxInputDepth', max: 128, actual: 129 });
    expect(plugin.calls).toEqual(['beforeEvaluate', 'afterEvaluate']);
  });

  it('holds the input to maxInputLeaves', async () => {
    // The nodes of data (3 keys and 3 scalars) and meta.tenantId and effectiveDate: 10.
    const engine = engineWith(spyingPlugin(), { limits: { maxInputLeaves: 10 } });
    await engine.evaluate(rules(1), makeInput({ data: { a: 1, b: 2, c: 3 } }));
    const error = await failureOf(() =>
      engine.evaluate(rules(1), makeInput({ data: { a: 1, b: 2, c: 3, d: 4 }, requestId: 'r2' })),
    );
    expect(error).toMatchObject({ limit: 'maxInputLeaves', max: 10, actual: 11 });
  });

  describe('at construction', () => {
    const refusal = (limits: unknown): EngineConfigError => {
      try {
        engineWith(spyingPlugin(), { limits: limits as never });
      } catch (error) {
        if (error instanceof EngineConfigError) {
          expect(error.path).toBe('/limits');
          return error;
        }
        throw error;
      }
      return expect.unreachable('should have thrown');
    };

    it('refuses a limit of 0', () => {
      expect(refusal({ maxRules: 0 }).reason).toBe('limits.maxRules must be a positive integer');
    });

    it('clips the name of an unknown limit it echoes (AI4)', () => {
      expect(() => resolveLimits({ ['k'.repeat(100_000)]: 1 } as never)).toThrow(
        expect.objectContaining({
          reasons: [expect.stringMatching(/^unknown limit: k+\.\.\. \[clipped\]$/)],
        }) as never,
      );
      let reasons: readonly string[] = [];
      try {
        resolveLimits({ ['k'.repeat(100_000)]: 1 } as never);
      } catch (error) {
        reasons = (error as { reasons: readonly string[] }).reasons;
      }
      expect((reasons[0] ?? '').length).toBeLessThan(200);
    });

    it('refuses an unknown limit', () => {
      expect(refusal({ maxRulez: 5 }).reason).toBe('unknown limit: maxRulez');
    });

    it('refuses a maxInputDepth above 1000, the limit of validateProofInput', () => {
      expect(refusal({ maxInputDepth: 1001 }).reason).toBe(
        'limits.maxInputDepth must be at most 1000',
      );
      expect(() => engineWith(spyingPlugin(), { limits: { maxInputDepth: 1000 } })).not.toThrow();
    });
  });
});
