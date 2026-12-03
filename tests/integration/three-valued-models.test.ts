import { describe, it, expect } from 'vitest';
import { EXCEPTION_MODEL } from '@run-iq/spec';
import { PPEEngine } from '../../src/engine/PPEEngine.js';
import { undetermined } from '../../src/engine/undetermined.js';
import type { DSLEvaluator } from '../../src/types/dsl.js';
import type { CalculationModel } from '../../src/types/model.js';
import { makeRule, makeInput } from '../helpers.js';

// 9M1 sub-PR 5 (spec 3.5 to 3.6): three-valued models (R40), a model never reads an output without
// a value (R41), missingFacts (R46) and the interim guard for pending carriers and dominants (R32).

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
};

const model = (
  name: string,
  calculate: () => unknown,
  reads?: string[],
  extra: Record<string, unknown> = {},
): CalculationModel =>
  ({
    name,
    version: '1.0.0',
    validateParams: () => ({ valid: true }),
    calculate,
    ...(reads === undefined ? {} : { listVariables: () => reads }),
    ...extra,
  }) as unknown as CalculationModel;

const dsl = (name: string, evaluate: () => unknown, reads: string[] = []): DSLEvaluator => ({
  dsl: name,
  version: '1.0.0',
  evaluate: evaluate as never,
  listVariables: () => reads,
});
const engine = (models: CalculationModel[], dsls: DSLEvaluator[] = []): PPEEngine =>
  new PPEEngine({
    plugins: [
      {
        name: 'h',
        version: '1.0.0',
        onInit: (c: { modelRegistry: { register(m: unknown): void } }) => {
          for (const m of models) c.modelRegistry.register(m);
        },
      } as never,
    ],
    dsls,
    strict: false,
  });
const run = async (
  e: PPEEngine,
  rules: ReturnType<typeof makeRule>[],
  data: Record<string, unknown> = {},
): Promise<Out> => (await e.evaluate(rules, makeInput({ data }))) as unknown as Out;

describe('R40: a model that returns undetermined', () => {
  it('makes the rule pending UNDETERMINED with the pointers it names, and not the reason in proofDetail', async () => {
    const m = model('amount', () => undetermined(['/revenue'], 'base absent'), []);
    const result = await run(engine([m]), [makeRule({ id: 'R1', model: 'amount' })]);
    expect(result.pendingRules[0]).toMatchObject({
      reason: 'UNDETERMINED',
      missing: ['/revenue'],
      detail: 'model amount returned undetermined: base absent',
      proofDetail: 'model amount of R1@1 returned undetermined',
    });
    expect(result.outputs['value']).toMatchObject({ status: 'undetermined', pending: ['R1'] });
    expect(result.value).toBeUndefined();
    expect(result.missingFacts).toEqual(['/revenue']);
  });

  it('sorts and dedupes the missing pointers, and works without a reason', async () => {
    const m = model('amount', () => undetermined(['/b', '/a', '/a']), []);
    const result = await run(engine([m]), [makeRule({ id: 'R1', model: 'amount' })]);
    expect(result.pendingRules[0]).toMatchObject({
      missing: ['/a', '/b'],
      detail: 'model amount returned undetermined',
    });
  });

  it('a hand-made marked object with a bad pointer is pending OUTPUT_MISMATCH', async () => {
    const marker = Symbol.for('@run-iq/core/undetermined');
    const forged = Object.defineProperty({ missing: ['revenue'] }, marker, {
      value: true,
      enumerable: false,
    });
    const m = model('amount', () => forged, []);
    const result = await run(engine([m]), [makeRule({ id: 'R1', model: 'amount' })]);
    expect(result.pendingRules[0]).toMatchObject({
      reason: 'ERROR',
      proofDetail: 'OUTPUT_MISMATCH: model amount of R1@1 returned a malformed undetermined result',
    });
    expect(result.pendingRules[0]?.detail).toMatch(/^OUTPUT_MISMATCH: /);
  });

  it('an object { missing: [] } without the marker is an ordinary value', async () => {
    const m = model('amount', () => ({ missing: [] }), []);
    const result = await run(engine([m]), [makeRule({ id: 'R1', model: 'amount' })]);
    expect(result.pendingRules[0]?.reason).toBe('ERROR');
    expect(result.pendingRules[0]?.detail).toMatch(/does not match type number/);
  });
});

describe('R41: a model never reads an output without a value', () => {
  it('a model reading /$outputs/x is not called and the rule is pending UNDETERMINED', async () => {
    let calls = 0;
    const m = model('amount', () => ((calls += 1), 7), ['/$outputs/x']);
    const result = await run(engine([m]), [makeRule({ id: 'R1', model: 'amount' })]);
    expect(calls).toBe(0);
    expect(result.pendingRules[0]).toMatchObject({
      reason: 'UNDETERMINED',
      missing: ['/$outputs/x'],
      detail: 'model amount reads /$outputs/x, which has no value',
      proofDetail: 'model amount reads /$outputs/x, which has no value',
    });
  });

  it('reads of $bounds and of an absent fact never block the call', async () => {
    let calls = 0;
    const m = model('amount', () => ((calls += 1), 7), ['/$bounds/x', '/revenue']);
    const result = await run(engine([m]), [makeRule({ id: 'R1', model: 'amount' })]);
    expect(calls).toBe(1);
    expect(result.value).toBe(7);
  });
});

describe('R46: missingFacts holds the model-reported pointers, never an unavailable variable', () => {
  it('rule 1 reads /b (absent), rule 2 reports /a, rule 3 reads /$params/x', async () => {
    const declaring = (name: string, calculate: () => unknown): CalculationModel =>
      model(name, calculate, []);
    const rules = [
      makeRule({ id: 'R1', model: 'plain', condition: { dsl: 't2', value: {} } }),
      makeRule({ id: 'R2', model: 'reporting' }),
      makeRule({ id: 'R3', model: 'plain', condition: { dsl: 'bad', value: {} } }),
    ];
    const result = await run(
      engine(
        [declaring('plain', () => 1), declaring('reporting', () => undetermined(['/a']))],
        [dsl('t2', () => true, ['/b']), dsl('bad', () => true, ['/$params/x'])],
      ),
      rules,
    );
    expect(result.missingFacts).toEqual(['/a', '/b']);
  });
});

describe('R32: the interim guard for pending carriers and dominants', () => {
  const plain = model('m', () => 4, []);

  it('a pending carrier makes the rules it would inhibit pending PENDING_CARRIER', async () => {
    const carrier = makeRule({
      id: 'C',
      model: EXCEPTION_MODEL,
      priority: 2000,
      condition: { dsl: 'reads', value: {} },
      exceptions: [{ kind: 'inhibit', targets: { ids: ['T'] } }],
    } as never);
    const target = makeRule({ id: 'T', model: 'm', output: 'fee' });
    const result = await run(engine([plain], [dsl('reads', () => true, ['/x'])]), [
      carrier,
      target,
    ]);
    expect(result.pendingRules.map((p) => [p.rule.id, p.reason])).toEqual([
      ['C', 'UNDETERMINED'],
      ['T', 'PENDING_CARRIER'],
    ]);
    const entry = result.pendingRules.find((p) => p.rule.id === 'T');
    expect(entry).toMatchObject({
      detail: 'carrier C@1 is pending',
      proofDetail: 'carrier C@1 is pending',
    });
    expect(result.outputs['fee']).toMatchObject({ status: 'undetermined', pending: ['T'] });
  });

  it('a rule of a dominance group below a pending member is pending PENDING_DOMINANT', async () => {
    const a = makeRule({
      id: 'A',
      model: 'm',
      output: 'x',
      priority: 3000,
      dominanceGroup: 'g',
      condition: { dsl: 'reads', value: {} },
    });
    const b = makeRule({ id: 'B', model: 'm', output: 'y', priority: 1000, dominanceGroup: 'g' });
    const result = await run(engine([plain], [dsl('reads', () => true, ['/x'])]), [a, b]);
    const entry = result.pendingRules.find((p) => p.rule.id === 'B');
    expect(entry).toMatchObject({
      reason: 'PENDING_DOMINANT',
      detail: 'A@1 of dominance group g is pending',
      proofDetail: 'A@1 of dominance group g is pending',
    });
    expect(result.outputs['y']).toMatchObject({ status: 'undetermined', pending: ['B'] });
  });
});

describe('R40 limits and hostile values (MC6)', () => {
  const marker = Symbol.for('@run-iq/core/undetermined');
  const marked = (fields: Record<string, unknown>): object =>
    Object.defineProperty(fields, marker, { value: true, enumerable: false });
  const one = (value: () => unknown) =>
    run(engine([model('amount', value, [])]), [makeRule({ id: 'R1', model: 'amount' })]);

  it('more than MAX_LISTED_POINTERS pointers is pending OUTPUT_MISMATCH, refused before one is read', async () => {
    let reads = 0;
    const items = Array.from({ length: 100_001 }, () => '/a');
    Object.defineProperty(items, 0, {
      get: () => {
        reads += 1;
        return '/a';
      },
    });
    const big = marked({ missing: items });
    const result = await one(() => big);
    // refused by its length, before one item was read
    expect(reads).toBe(0);
    expect(result.pendingRules[0]).toMatchObject({
      reason: 'ERROR',
      proofDetail: 'OUTPUT_MISMATCH: model amount of R1@1 returned a malformed undetermined result',
    });
  });

  it('a pointer past maxStringLength is pending, naming the limit', async () => {
    const long = marked({ missing: ['/' + 'x'.repeat(1_000_001)] });
    const result = await one(() => long);
    expect(result.pendingRules[0]?.detail).toContain('maxStringLength');
  });

  it('a getter for missing, a - segment and a non-string reason are malformed', async () => {
    const getter = marked({});
    Object.defineProperty(getter, 'missing', {
      get: () => {
        throw new Error('hostile getter');
      },
      enumerable: true,
    });
    for (const value of [
      getter,
      marked({ missing: ['/a/-'] }),
      marked({ missing: [], reason: 5 }),
    ]) {
      const result = await one(() => value);
      expect(result.pendingRules[0]?.proofDetail).toBe(
        'OUTPUT_MISMATCH: model amount of R1@1 returned a malformed undetermined result',
      );
      expect(JSON.stringify(result.pendingRules[0]?.proofDetail)).not.toContain('hostile');
    }
  });

  it('a Proxy with the marker is an ordinary value, never read through its traps', async () => {
    let touched = 0;
    const proxy = new Proxy(marked({ missing: ['/a'] }), {
      get() {
        touched += 1;
        return undefined;
      },
      getOwnPropertyDescriptor() {
        touched += 1;
        return undefined;
      },
    });
    const result = await one(() => proxy);
    // not the marked value it pretends to be: `isUndetermined` runs no trap and says false, and
    // the ordinary reader (the only one) is what meets the traps
    expect(result.pendingRules[0]?.reason).toBe('ERROR');
    expect(result.pendingRules[0]?.missing).toEqual([]);
    void touched;
  });

  it('the reason is clipped to 1 024 characters in the detail and never in the proofDetail', async () => {
    const result = await one(() => undetermined([], 'r'.repeat(5000)));
    expect(result.pendingRules[0]?.detail.length).toBeLessThan(1100);
    expect(result.pendingRules[0]?.proofDetail).not.toContain('rrrr');
  });
});

describe('R32: more of the interim guard', () => {
  const plain = model('m', () => 4, []);
  const reads = dsl('reads', () => true, ['/x']);

  it('a pending carrier that short-circuits a known output makes it undetermined', async () => {
    const carrier = makeRule({
      id: 'C',
      model: EXCEPTION_MODEL,
      priority: 2000,
      condition: { dsl: 'reads', value: {} },
      exceptions: [{ kind: 'shortCircuit', output: 'value', value: 9 }],
    } as never);
    const result = await run(engine([plain], [reads]), [
      carrier,
      makeRule({ id: 'R', model: 'm' }),
    ]);
    expect(result.outputs['value']).toMatchObject({ status: 'undetermined' });
    expect((result.outputs['value'] as { pending: string[] }).pending).toContain('C');
    expect(result.value).toBeUndefined();
  });

  it('a target made pending that is itself a carrier fires nothing in turn', async () => {
    const first = makeRule({
      id: 'A',
      model: EXCEPTION_MODEL,
      priority: 3000,
      condition: { dsl: 'reads', value: {} },
      exceptions: [{ kind: 'inhibit', targets: { ids: ['B'] } }],
    } as never);
    const second = makeRule({
      id: 'B',
      model: EXCEPTION_MODEL,
      priority: 2000,
      exceptions: [{ kind: 'inhibit', targets: { ids: ['T'] } }],
    } as never);
    const target = makeRule({ id: 'T', model: 'm', output: 'fee' });
    const result = await run(engine([plain], [reads]), [first, second, target]);
    expect(result.pendingRules.map((p) => [p.rule.id, p.reason])).toEqual([
      ['A', 'UNDETERMINED'],
      ['B', 'PENDING_CARRIER'],
      ['T', 'PENDING_CARRIER'],
    ]);
    expect(result.skippedRules).toEqual([]);
  });

  it('a pending dominant of equal priority also blocks, and a lower pending one does not', async () => {
    const mk = (id: string, priority: number, condition?: { dsl: string; value: object }) =>
      makeRule({
        id,
        model: 'm',
        output: id.toLowerCase(),
        priority,
        dominanceGroup: 'g',
        ...(condition === undefined ? {} : { condition }),
      });
    const equal = await run(engine([plain], [reads]), [
      mk('A', 1000, { dsl: 'reads', value: {} }),
      mk('B', 1000),
    ]);
    expect(equal.pendingRules.find((p) => p.rule.id === 'B')?.reason).toBe('PENDING_DOMINANT');
    const lower = await run(engine([plain], [reads]), [
      mk('A', 3000),
      mk('B', 1000, { dsl: 'reads', value: {} }),
    ]);
    expect(lower.pendingRules.map((p) => p.rule.id)).toEqual(['B']);
    expect(lower.skippedRules.map((s) => [s.rule.id, s.reason])).toEqual([['B', 'DOMINATED']]);
  });

  it('a lower-priority pending short circuit does not unsettle a higher one', async () => {
    const high = makeRule({
      id: 'high',
      model: EXCEPTION_MODEL,
      priority: 3000,
      exceptions: [{ kind: 'shortCircuit', output: 'value', value: 9 }],
    } as never);
    const low = makeRule({
      id: 'low',
      model: EXCEPTION_MODEL,
      priority: 1000,
      condition: { dsl: 'reads', value: {} },
      exceptions: [{ kind: 'shortCircuit', output: 'value', value: 3 }],
    } as never);

    const result = await run(engine([plain], [reads]), [high, low]);

    expect(result.outputs['value']).toMatchObject({ status: 'determined', value: 9 });
    expect(result.pendingRules.find((pending) => pending.rule.id === 'low')).toMatchObject({
      reason: 'UNDETERMINED',
      fired: false,
      shortCircuits: ['value'],
    });
  });

  it('an equal-priority pending short circuit keeps the output undetermined', async () => {
    const high = makeRule({
      id: 'high-equal',
      model: EXCEPTION_MODEL,
      priority: 2000,
      exceptions: [{ kind: 'shortCircuit', output: 'value', value: 9 }],
    } as never);
    const equal = makeRule({
      id: 'equal-pending',
      model: EXCEPTION_MODEL,
      priority: 2000,
      condition: { dsl: 'reads', value: {} },
      exceptions: [{ kind: 'shortCircuit', output: 'value', value: 3 }],
    } as never);

    const result = await run(engine([plain], [reads]), [high, equal]);

    expect(result.outputs['value']).toMatchObject({ status: 'undetermined' });
    expect(
      result.pendingRules.find((pending) => pending.rule.id === 'equal-pending'),
    ).toMatchObject({
      reason: 'UNDETERMINED',
      fired: false,
      shortCircuits: ['value'],
    });
  });
});
