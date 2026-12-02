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
