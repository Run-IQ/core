import { afterEach, describe, it, expect, vi } from 'vitest';
import { EXCEPTION_MODEL, comparePointers } from '@run-iq/spec';
import { PPEEngine } from '../../src/engine/PPEEngine.js';
import type { PPEEngineConfig } from '../../src/engine/PPEEngine.js';
import { undetermined } from '../../src/engine/undetermined.js';
import { clip } from '../../src/utils/frozenCopy.js';
import type { DSLEvaluator } from '../../src/types/dsl.js';
import type { CalculationModel } from '../../src/types/model.js';
import { makeRule, makeInput, InMemorySnapshotAdapter } from '../helpers.js';

// 9M1 sub-PR 5, round 1 of the audit (V1 to V12).

afterEach(() => {
  vi.useRealTimers();
});

type Out = {
  pendingRules: Array<{
    rule: { id: string };
    reason: string;
    detail: string;
    proofDetail: string;
    missing: string[];
  }>;
  skippedRules: Array<{ rule: { id: string }; reason: string; detail: string }>;
  appliedRules: Array<{ id: string }>;
  outputs: Record<string, Record<string, unknown>>;
  value: number | undefined;
  missingFacts: string[];
  readsUndeclared: string[];
};

const model = (
  name: string,
  calculate: (...args: unknown[]) => unknown,
  extra: Record<string, unknown> = {},
): CalculationModel =>
  ({
    name,
    version: '1.0.0',
    validateParams: () => ({ valid: true }),
    calculate,
    ...extra,
  }) as unknown as CalculationModel;
const dsl = (name: string, evaluate: () => unknown, reads: string[] = []): DSLEvaluator => ({
  dsl: name,
  version: '1.0.0',
  evaluate: evaluate as never,
  listVariables: () => reads,
});
const engine = (
  models: CalculationModel[],
  dsls: DSLEvaluator[] = [],
  extra: Partial<PPEEngineConfig> = {},
  plugin: Record<string, unknown> = {},
): PPEEngine =>
  new PPEEngine({
    plugins: [
      {
        name: 'h',
        version: '1.0.0',
        onInit: (c: { modelRegistry: { register(m: unknown): void } }) => {
          for (const m of models) c.modelRegistry.register(m);
        },
        ...plugin,
      } as never,
    ],
    dsls,
    strict: false,
    ...extra,
  });
const run = async (
  e: PPEEngine,
  rules: ReturnType<typeof makeRule>[],
  data: Record<string, unknown> = {},
): Promise<Out> => (await e.evaluate(rules, makeInput({ data }))) as unknown as Out;
const plain = (): CalculationModel => model('m', () => 4, { listVariables: () => [] });

describe('V1: the deadline is checked whatever the model answered', () => {
  const slow = (): void => {
    vi.advanceTimersByTime(60);
  };
  const reject = async (
    m: CalculationModel,
    extra: Partial<PPEEngineConfig> = {},
    output?: string,
  ) => {
    vi.useFakeTimers({ toFake: ['performance'] });
    const adapter = new InMemorySnapshotAdapter();
    const onError = vi.fn();
    const e = engine(
      [m],
      [],
      { timeout: { pipeline: 50 }, snapshot: adapter, ...extra },
      { onError },
    );
    const error = await e
      .evaluate(
        [makeRule({ id: 'R1', model: m.name, ...(output === undefined ? {} : { output }) })],
        makeInput(),
      )
      .catch((x: unknown) => x);
    expect(error).toMatchObject({ name: 'PipelineTimeoutError' });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(await adapter.exists('test-request-001')).toBe(false);
  };

  it('a slow model that answers undetermined', async () => {
    await reject(model('slow', () => (slow(), undetermined(['/a']))));
  });

  it('a slow model that writes into its input and is caught', async () => {
    await reject(
      model('slow', (_i, _r, params) => {
        slow();
        try {
          (params as Record<string, unknown>)['x'] = 1;
        } catch {
          // the write was refused; the call is tainted
        }
        return 1;
      }),
    );
  });

  it('a slow model that throws on a refused write', async () => {
    await reject(
      model('slow', (_i, _r, params) => {
        slow();
        (params as Record<string, unknown>)['x'] = 1;
        return 1;
      }),
    );
  });

  it('a slow model whose output is past maxRuleLeaves', async () => {
    await reject(
      model('slow', () => (slow(), { list: Array.from({ length: 300 }, () => 1) }), {
        output: { type: 'object', combine: 'highestPriority' },
      }),
      { limits: { maxRuleLeaves: 100 } },
      'o',
    );
  });
});

describe('V2: a carrier pending for its short-circuit blocks its other targets (R33 and R32)', () => {
  const target = (): ReturnType<typeof makeRule> =>
    makeRule({ id: 'T', model: 'm', output: 'fee' });
  const carrier = (exceptions: unknown[]): ReturnType<typeof makeRule> =>
    makeRule({ id: 'C', model: EXCEPTION_MODEL, priority: 2000, exceptions } as never);

  it('the inhibit target is pending PENDING_CARRIER and its output undetermined', async () => {
    const c = carrier([
      { kind: 'shortCircuit', output: 'w', value: 1 },
      { kind: 'inhibit', targets: { ids: ['T'] } },
    ]);
    const result = await run(engine([plain()]), [c, target()]);
    expect(result.pendingRules.map((p) => [p.rule.id, p.reason])).toEqual([
      ['C', 'ERROR'],
      ['T', 'PENDING_CARRIER'],
    ]);
    expect(result.outputs['fee']).toMatchObject({ status: 'undetermined', pending: ['T'] });
  });

  it('the substitute target is pending too', async () => {
    const c = carrier([
      { kind: 'shortCircuit', output: 'w', value: 1 },
      { kind: 'substitute', targets: { ids: ['T'] }, params: { a: 1 } },
    ]);
    const result = await run(engine([plain()]), [c, target()]);
    expect(result.pendingRules.find((p) => p.rule.id === 'T')?.reason).toBe('PENDING_CARRIER');
  });
});

describe('V3: a rule below a dominator that ended pending in execution is pending, not dominated', () => {
  it('A answers undetermined, B is PENDING_DOMINANT and its output undetermined', async () => {
    const a = makeRule({ id: 'A', model: 'und', output: 'x', priority: 3000, dominanceGroup: 'g' });
    const b = makeRule({ id: 'B', model: 'm', output: 'y', priority: 1000, dominanceGroup: 'g' });
    const und = model('und', () => undetermined(['/q']), { listVariables: () => [] });
    const result = await run(engine([und, plain()]), [a, b]);
    expect(result.skippedRules).toEqual([]);
    expect(result.pendingRules.map((p) => [p.rule.id, p.reason])).toEqual([
      ['A', 'UNDETERMINED'],
      ['B', 'PENDING_DOMINANT'],
    ]);
    expect(result.pendingRules[1]?.detail).toBe('A@1 of dominance group g is pending');
    expect(result.outputs['y']).toMatchObject({ status: 'undetermined', pending: ['B'] });
  });
});

describe('V4: after a substitution the model is asked what it reads with the final params', () => {
  it('a model that reads an output only with the substituted params is not called', async () => {
    let calls = 0;
    const m = model('m', () => ((calls += 1), 7), {
      listVariables: (p: unknown) => ((p as { dep?: boolean }).dep ? ['/$outputs/x'] : []),
    });
    const carrier = makeRule({
      id: 'C',
      model: EXCEPTION_MODEL,
      priority: 2000,
      exceptions: [{ kind: 'substitute', targets: { ids: ['R1'] }, params: { dep: true } }],
    } as never);
    const r1 = makeRule({ id: 'R1', model: 'm', params: { dep: false } });
    const result = await run(engine([m]), [carrier, r1]);
    expect(calls).toBe(0);
    expect(result.pendingRules.find((p) => p.rule.id === 'R1')).toMatchObject({
      reason: 'UNDETERMINED',
      missing: ['/$outputs/x'],
    });
  });

  it('a substituted model that now reads an unavailable variable is pending INVALID_RULE', async () => {
    const m = model('m', () => 7, {
      listVariables: (p: unknown) => ((p as { dep?: boolean }).dep ? ['/$params/x'] : []),
    });
    const carrier = makeRule({
      id: 'C',
      model: EXCEPTION_MODEL,
      priority: 2000,
      exceptions: [{ kind: 'substitute', targets: { ids: ['R1'] }, params: { dep: true } }],
    } as never);
    const result = await run(engine([m]), [
      carrier,
      makeRule({ id: 'R1', model: 'm', params: { dep: false } }),
    ]);
    expect(result.pendingRules.find((p) => p.rule.id === 'R1')?.detail).toBe(
      'INVALID_RULE: reads /$params, not available',
    );
  });
});

describe('V6: each deadline site rejects before anything after it runs', () => {
  const slow = (): void => {
    vi.advanceTimersByTime(60);
  };
  const setup = (parts: {
    model?: Record<string, unknown>;
    plugin?: Record<string, unknown>;
    dsls?: DSLEvaluator[];
    rule?: Record<string, unknown>;
  }) => {
    vi.useFakeTimers({ toFake: ['performance'] });
    const calls = { n: 0 };
    const adapter = new InMemorySnapshotAdapter();
    const onError = vi.fn();
    const m = model('q', () => ((calls.n += 1), 5), parts.model ?? {});
    const e = engine(
      [m],
      parts.dsls ?? [],
      { timeout: { pipeline: 50 }, snapshot: adapter },
      { onError, ...(parts.plugin ?? {}) },
    );
    return {
      e,
      calls,
      adapter,
      onError,
      rule: makeRule({ id: 'R1', model: 'q', ...(parts.rule ?? {}) }),
    };
  };

  it.each([
    ['validateParams', { model: { validateParams: () => (slow(), { valid: true }) } }],
    ['listVariables', { model: { listVariables: () => (slow(), []) } }],
    [
      'beforeEvaluate',
      {
        plugin: { beforeEvaluate: (input: unknown, rules: unknown) => (slow(), { input, rules }) },
      },
    ],
  ])('%s: the model is never called', async (_name, parts) => {
    const { e, calls, onError, rule } = setup(parts as never);
    const error = await e.evaluate([rule], makeInput()).catch((x: unknown) => x);
    expect(error).toMatchObject({ name: 'PipelineTimeoutError' });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(calls.n).toBe(0);
  });

  it('afterEvaluate: rejects, nothing saved', async () => {
    const { e, adapter, rule } = setup({ plugin: { afterEvaluate: () => (slow(), undefined) } });
    const error = await e.evaluate([rule], makeInput()).catch((x: unknown) => x);
    expect(error).toMatchObject({ name: 'PipelineTimeoutError' });
    expect(await adapter.exists('test-request-001')).toBe(false);
  });

  it('evaluateTruth: the model is never called', async () => {
    const t3: DSLEvaluator = {
      dsl: 't3',
      version: '1.0.0',
      capabilities: { exactDecimals: false, threeValued: true },
      evaluate: () => {
        throw new Error('never');
      },
      evaluateTruth: () => (slow(), { value: true }),
      listVariables: () => [],
    };
    const { e, calls, rule } = setup({ dsls: [t3], rule: { condition: { dsl: 't3', value: {} } } });
    const error = await e.evaluate([rule], makeInput()).catch((x: unknown) => x);
    expect(error).toMatchObject({ name: 'PipelineTimeoutError' });
    expect(calls.n).toBe(0);
  });
});

describe('V7: missingFacts is frozen', () => {
  it('empty and not', async () => {
    const empty = await run(engine([plain()]), [makeRule({ id: 'R', model: 'm' })]);
    expect(Object.isFrozen(empty.missingFacts)).toBe(true);
    const reporting = model('r', () => undetermined(['/a']), { listVariables: () => [] });
    const full = await run(engine([reporting]), [makeRule({ id: 'R', model: 'r' })]);
    expect(full.missingFacts).toEqual(['/a']);
    expect(Object.isFrozen(full.missingFacts)).toBe(true);
  });
});

describe('V8: orders', () => {
  const ORDER = ['/a-c', '/a/b', '/a'];
  const SORTED = [...ORDER].sort(comparePointers);

  it('the model missing, the condition reads and their union follow comparePointers', async () => {
    expect(SORTED).not.toEqual([...ORDER].sort());
    const reporting = model('r', () => undetermined(ORDER), { listVariables: () => [] });
    const viaModel = await run(engine([reporting]), [makeRule({ id: 'R', model: 'r' })]);
    expect(viaModel.pendingRules[0]?.missing).toEqual(SORTED);
    expect(viaModel.missingFacts).toEqual(SORTED);
    const viaCondition = await run(engine([plain()], [dsl('reads', () => true, ORDER)]), [
      makeRule({ id: 'R', model: 'm', condition: { dsl: 'reads', value: {} } }),
    ]);
    expect(viaCondition.pendingRules[0]?.missing).toEqual(SORTED);
    const union = await run(
      engine([reporting, plain()], [dsl('reads', () => true, ['/z', '/a-c'])]),
      [
        makeRule({ id: 'R1', model: 'r' }),
        makeRule({ id: 'R2', model: 'm', condition: { dsl: 'reads', value: {} } }),
      ],
    );
    expect(union.missingFacts).toEqual(['/a', '/a/b', '/a-c', '/z']);
  });

  it('R41: the output pointers are sorted and unique', async () => {
    const m = model('m', () => 1, {
      listVariables: () => ['/$outputs/b', '/$outputs/a', '/$outputs/a'],
    });
    const result = await run(engine([m]), [makeRule({ id: 'R', model: 'm' })]);
    expect(result.pendingRules[0]?.missing).toEqual(['/$outputs/a', '/$outputs/b']);
  });

  it('R32: the pending member named is the first in priority order', async () => {
    const mk = (id: string, priority: number) =>
      makeRule({
        id,
        model: 'm',
        output: id.toLowerCase(),
        priority,
        dominanceGroup: 'g',
        condition: { dsl: 'reads', value: {} },
      });
    const low = makeRule({ id: 'L', model: 'm', output: 'l', priority: 100, dominanceGroup: 'g' });
    const result = await run(engine([plain()], [dsl('reads', () => true, ['/x'])]), [
      mk('B', 2000),
      mk('A', 3000),
      low,
    ]);
    expect(result.pendingRules.find((p) => p.rule.id === 'L')?.detail).toBe(
      'A@1 of dominance group g is pending',
    );
  });

  it('R32: two pending carriers target one rule, the first in order is named, pendingRules is in identity order', async () => {
    const carrier = (id: string, priority: number) =>
      makeRule({
        id,
        model: EXCEPTION_MODEL,
        priority,
        condition: { dsl: 'reads', value: {} },
        exceptions: [{ kind: 'inhibit', targets: { ids: ['T'] } }],
      } as never);
    const result = await run(engine([plain()], [dsl('reads', () => true, ['/x'])]), [
      carrier('Z', 2000),
      carrier('Y', 3000),
      makeRule({ id: 'T', model: 'm' }),
    ]);
    expect(result.pendingRules.find((p) => p.rule.id === 'T')?.detail).toBe(
      'carrier Y@1 is pending',
    );
    expect(result.pendingRules.map((p) => p.rule.id)).toEqual(['T', 'Y', 'Z']);
    const equal = await run(engine([plain()], [dsl('reads', () => true, ['/x'])]), [
      carrier('B', 2000),
      carrier('A', 2000),
      makeRule({ id: 'T', model: 'm' }),
    ]);
    expect(equal.pendingRules.find((p) => p.rule.id === 'T')?.detail).toBe(
      'carrier A@1 is pending',
    );
  });
});

describe('V9: the reader of an undetermined value', () => {
  const marker = Symbol.for('@run-iq/core/undetermined');
  const marked = (fields: object): object =>
    Object.defineProperty(fields, marker, { value: true, enumerable: false });
  const one = (value: () => unknown) =>
    run(engine([model('amount', value, { listVariables: () => [] })]), [
      makeRule({ id: 'R1', model: 'amount' }),
    ]);

  it('an accessor reason is malformed', async () => {
    const withGetter = marked({ missing: [] });
    Object.defineProperty(withGetter, 'reason', { get: () => 'x', enumerable: true });
    const result = await one(() => withGetter);
    expect(result.pendingRules[0]?.proofDetail).toBe(
      'OUTPUT_MISMATCH: model amount of R1@1 returned a malformed undetermined result',
    );
  });

  it('the reason is clipped exactly as the engine clips a text', async () => {
    const reason = 'r'.repeat(5000);
    const result = await one(() => undetermined([], reason));
    expect(result.pendingRules[0]?.detail).toBe(
      `model amount returned undetermined: ${clip(reason)}`,
    );
  });

  it('the whole document is not a pointer to report', async () => {
    const result = await one(() => marked({ missing: [''] }));
    expect(result.pendingRules[0]?.reason).toBe('ERROR');
    expect(result.missingFacts).toEqual([]);
  });
});

describe('V11: no prototype read on engine-built rule objects', () => {
  const poisoned = async <T>(key: string, value: unknown, go: () => Promise<T>): Promise<T> => {
    (Object.prototype as unknown as Record<string, unknown>)[key] = value;
    try {
      return await go();
    } finally {
      delete (Object.prototype as unknown as Record<string, unknown>)[key];
    }
  };

  it('Object.prototype.dominanceGroup puts no rule in a group', async () => {
    const result = await poisoned('dominanceGroup', 'g', () =>
      run(engine([plain()]), [
        makeRule({ id: 'A', model: 'm', output: 'a', priority: 2000 }),
        makeRule({ id: 'B', model: 'm', output: 'b', priority: 1000 }),
      ]),
    );
    expect(result.skippedRules).toEqual([]);
    expect(result.appliedRules.map((r) => r.id)).toEqual(['A', 'B']);
  });

  it('Object.prototype.exceptions makes no rule a carrier', async () => {
    const result = await poisoned(
      'exceptions',
      [{ kind: 'inhibit', targets: { ids: ['T'] } }],
      () =>
        run(engine([plain()]), [
          makeRule({ id: 'A', model: 'm', priority: 2000 }),
          makeRule({ id: 'T', model: 'm', priority: 1000 }),
        ]),
    );
    expect(result.skippedRules).toEqual([]);
    expect(result.appliedRules.map((r) => r.id)).toEqual(['A', 'T']);
  });
});

describe('V12: the model reads come from the model alone', () => {
  it('a three-valued condition that reads /$outputs/x does not stop a model that reads nothing', async () => {
    let calls = 0;
    const m = model('m', () => ((calls += 1), 7), { listVariables: () => [] });
    const t3: DSLEvaluator = {
      dsl: 't3',
      version: '1.0.0',
      capabilities: { exactDecimals: false, threeValued: true },
      evaluate: () => {
        throw new Error('never');
      },
      evaluateTruth: () => ({ value: true }),
      listVariables: () => ['/$outputs/x'],
    };
    const result = await run(engine([m], [t3]), [
      makeRule({ id: 'R1', model: 'm', condition: { dsl: 't3', value: {} } }),
    ]);
    // the condition's read is its own: the model reads nothing, so it is called
    expect(calls).toBe(1);
    expect(result.pendingRules).toEqual([]);
    expect(result.value).toBe(7);
  });
});

describe('round 2 of the audit (V8)', () => {
  it('R41: the output pointers follow comparePointers, not the text order', async () => {
    const m = model('m', () => 1, { listVariables: () => ['/$outputs/a-c', '/$outputs/a/b'] });
    const result = await run(engine([m]), [makeRule({ id: 'R', model: 'm' })]);
    expect(['/$outputs/a-c', '/$outputs/a/b'].sort()).toEqual(['/$outputs/a-c', '/$outputs/a/b']);
    expect(result.pendingRules[0]?.missing).toEqual(['/$outputs/a/b', '/$outputs/a-c']);
  });

  it('a chain of pending carriers names the first in priority order', async () => {
    const reads = dsl('reads', () => true, ['/x']);
    const carrier = (id: string, priority: number, targets: string[], condition = false) =>
      makeRule({
        id,
        model: EXCEPTION_MODEL,
        priority,
        ...(condition ? { condition: { dsl: 'reads', value: {} } } : {}),
        exceptions: [{ kind: 'inhibit', targets: { ids: targets } }],
      } as never);
    // C1 is pending and blocks C2 and C3 (given in the order C3, C2); both then target T
    const result = await run(engine([plain()], [reads]), [
      carrier('C3', 2000, ['T']),
      carrier('C2', 3000, ['T']),
      makeRule({ id: 'T', model: 'm' }),
      carrier('C1', 4000, ['C2', 'C3'], true),
    ]);
    expect(result.pendingRules.find((p) => p.rule.id === 'T')?.detail).toBe(
      'carrier C2@1 is pending',
    );
  });

  it('a model that reports the same pointer twice gives it once', async () => {
    const reporting = model('r', () => undetermined(['/a', '/a']), { listVariables: () => [] });
    const result = await run(engine([reporting]), [makeRule({ id: 'R', model: 'r' })]);
    expect(result.pendingRules[0]?.missing).toEqual(['/a']);
  });
});
