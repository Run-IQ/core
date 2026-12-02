import { afterEach, describe, it, expect, vi } from 'vitest';
import { EXCEPTION_MODEL, comparePointers } from '@run-iq/spec';
import { PPEEngine } from '../../src/engine/PPEEngine.js';
import type { PPEEngineConfig } from '../../src/engine/PPEEngine.js';
import type { DSLEvaluator } from '../../src/types/dsl.js';
import { makeRule, makeInput, StubModel, ValueModel } from '../helpers.js';

// 9M1 sub-PR 2, round 1 of the audit (S1 to S9): the details of a pending rule and of the result.

const declaring = (name = 'm'): StubModel =>
  Object.assign(new StubModel(name, 5), { listVariables: () => [] as string[] });
const two = (name: string, evaluate: () => unknown, reads?: string[]): DSLEvaluator => ({
  dsl: name,
  version: '1.0.0',
  evaluate: evaluate as never,
  ...(reads === undefined ? {} : { listVariables: () => reads }),
});
const three = (name: string, truth: () => unknown, reads: string[] = []): DSLEvaluator => ({
  dsl: name,
  version: '1.0.0',
  capabilities: { exactDecimals: false, threeValued: true },
  evaluate: () => {
    throw new Error('never');
  },
  evaluateTruth: truth as never,
  listVariables: () => reads,
});
const engine = (
  dsls: DSLEvaluator[],
  extra: Partial<PPEEngineConfig> = {},
  models: Array<InstanceType<typeof StubModel> | ValueModel> = [declaring()],
): PPEEngine =>
  new PPEEngine({
    plugins: [
      {
        name: 'h',
        version: '1.0.0',
        onInit: (c) => {
          for (const m of models) c.modelRegistry.register(m);
        },
      },
    ],
    dsls,
    strict: false,
    ...extra,
  });
const cond = (dsl: string): { dsl: string; value: object } => ({ dsl, value: {} });
const boom = two('boom', () => {
  throw new Error('x');
});

afterEach(() => {
  vi.useRealTimers();
});

describe('S1: a fired exception carrier is applied, with no breakdown item and no trace step', () => {
  it('lists the carrier in appliedRules only', async () => {
    const carrier = makeRule({
      id: 'C',
      model: EXCEPTION_MODEL,
      priority: 9000,
      exceptions: [{ kind: 'inhibit', targets: { ids: ['R2'] } }],
    });
    const result = await engine([]).evaluate(
      [carrier, makeRule({ id: 'R2', model: 'm' }), makeRule({ id: 'R3', model: 'm' })],
      makeInput(),
    );
    expect(result.appliedRules.map((r) => r.id)).toEqual(['C', 'R3']);
    expect(result.skippedRules.map((s) => s.rule.id)).toEqual(['R2']);
    expect(result.breakdown.map((b) => b.ruleId)).toEqual(['R3']);
    expect(result.trace.steps.map((s) => s.ruleId)).toEqual(['R3']);
  });
});

describe('S2: a pending carrier feeds no output', () => {
  it('a carrier whose condition throws does not fail the evaluation and marks no output', async () => {
    const carrier = makeRule({
      id: 'C',
      model: EXCEPTION_MODEL,
      condition: cond('boom'),
      exceptions: [{ kind: 'inhibit', targets: { ids: ['R2'] } }],
    });
    const result = await engine([boom]).evaluate(
      [carrier, makeRule({ id: 'R2', model: 'm', output: 'tax' })],
      makeInput(),
    );
    // the carrier is pending and marks no output; what it would inhibit is pending too (R32)
    expect(result.pendingRules.map((p) => [p.rule.id, p.reason])).toEqual([
      ['C', 'ERROR'],
      ['R2', 'PENDING_CARRIER'],
    ]);
    expect(result.outputs['tax']).toMatchObject({ status: 'undetermined', pending: ['R2'] });
    expect(result.outputs['value']).toMatchObject({ status: 'determined' });
  });

  it('a carrier with a bad checksum in skip mode leaves the value output determined', async () => {
    const carrier = {
      ...makeRule({
        id: 'C',
        model: EXCEPTION_MODEL,
        exceptions: [{ kind: 'inhibit', targets: { ids: ['R9'] } }],
      }),
      checksum: 'x'.repeat(64),
    };
    const result = await engine([], { onChecksumMismatch: 'skip' }).evaluate(
      [carrier, makeRule({ id: 'R2', model: 'm' })],
      makeInput(),
    );
    expect(result.pendingRules.map((p) => p.rule.id)).toEqual(['C']);
    expect(result.outputs['value']).toMatchObject({ status: 'determined', value: 5 });
    expect(result.value).toBe(5);
  });
});

describe('S3: a pending rule is frozen, with its missing list (R3)', () => {
  it('the entry, its missing list and the list are frozen', async () => {
    const r = makeRule({ id: 'R1', model: 'm', condition: cond('reads') });
    const result = await engine([two('reads', () => true, ['/a'])]).evaluate([r], makeInput());
    const [entry] = result.pendingRules;
    expect(entry?.missing).toEqual(['/a']);
    expect(Object.isFrozen(result.pendingRules)).toBe(true);
    expect(Object.isFrozen(entry)).toBe(true);
    expect(Object.isFrozen(entry?.missing)).toBe(true);
  });

  it('a validation pending rule is frozen too', async () => {
    const bad = { ...makeRule({ id: 'R1', model: 'm' }), checksum: 'x'.repeat(64) };
    const result = await engine([], { onChecksumMismatch: 'skip' }).evaluate([bad], makeInput());
    expect(Object.isFrozen(result.pendingRules[0])).toBe(true);
    expect(Object.isFrozen(result.pendingRules[0]?.missing)).toBe(true);
  });
});

describe('S4: missing is sorted by comparePointers, without duplicates', () => {
  it('sorts and dedupes the absent reads, in missing, in the detail and in missingFacts', async () => {
    const r = makeRule({ id: 'R1', model: 'm', condition: cond('reads') });
    const reads = ['/revenue', '/b', '/a', '/a', '/10', '/9'];
    const result = await engine([two('reads', () => true, reads)]).evaluate([r], makeInput());
    const expected = [...new Set(reads)].sort(comparePointers);
    expect(expected).toEqual(['/10', '/9', '/a', '/b', '/revenue']);
    expect(result.pendingRules[0]?.missing).toEqual(expected);
    expect(result.pendingRules[0]?.detail).toBe(`condition reads ${expected.join(', ')}, absent`);
    expect(result.missingFacts).toEqual(expected);
  });
});

describe('S5: readsUndeclared and pendingRules follow compareRuleIdentity', () => {
  it('orders readsUndeclared by id then numeric version, not by label text', async () => {
    const plain = new StubModel('m', 1);
    const rules = [
      makeRule({ id: 'a', version: 10, model: 'm' }),
      makeRule({ id: 'a', version: 2, model: 'm' }),
      makeRule({ id: 'a-b', version: 1, model: 'm' }),
      makeRule({ id: 'a', version: 1, model: 'm' }),
    ];
    const result = await engine([], {}, [plain]).evaluate(rules, makeInput());
    expect(result.readsUndeclared).toEqual(['a@1', 'a@2', 'a@10', 'a-b@1']);
  });

  it('orders pendingRules by identity whatever the order of the rules', async () => {
    const b = makeRule({ id: 'b', model: 'm', condition: cond('boom') });
    const a = makeRule({ id: 'a', model: 'm', condition: cond('boom') });
    const result = await engine([boom]).evaluate([b, a], makeInput());
    expect(result.pendingRules.map((p) => p.rule.id)).toEqual(['a', 'b']);
  });
});

describe('S6: no outcome shape reads the prototype chain', () => {
  const polluted = async (key: string, run: () => Promise<unknown>): Promise<unknown> => {
    (Object.prototype as unknown as Record<string, unknown>)[key] = true;
    try {
      return await run();
    } finally {
      delete (Object.prototype as unknown as Record<string, unknown>)[key];
    }
  };

  it.each(['pending', 'kind'])('a polluted Object.prototype.%s changes no outcome', async (key) => {
    const f = makeRule({ id: 'F', model: 'm', condition: cond('no') });
    const d = makeRule({ id: 'D', model: 'm', condition: cond('boom') });
    const c = { ...makeRule({ id: 'K', model: 'm' }), checksum: 'x'.repeat(64) };
    const result = (await polluted(key, () =>
      engine([two('no', () => false), boom], { onChecksumMismatch: 'skip' }).evaluate(
        [f, d, c],
        makeInput(),
      ),
    )) as Awaited<ReturnType<PPEEngine['evaluate']>>;
    expect(result.skippedRules.map((s) => [s.rule.id, s.reason])).toEqual([
      ['F', 'CONDITION_FALSE'],
    ]);
    expect(result.pendingRules.map((p) => p.rule.id)).toEqual(['D', 'K']);
  });
});

describe('S8: gaps of the first audit', () => {
  it.each(['$x', '', 'a:b:c'])('R17: the output %j is refused in both modes', async (output) => {
    const rule = { ...makeRule({ id: 'R1', model: 'm' }), output };
    for (const mode of ['throw', 'skip'] as const) {
      const error = await engine([], { onChecksumMismatch: mode })
        .evaluate([rule], makeInput())
        .catch((x: unknown) => x);
      expect(error).toMatchObject({ name: 'ValidationError' });
      expect((error as { reasons: string[] }).reasons.join(' ')).toContain('/output');
    }
  });

  it('R22: the evaluateTruth call is timed too', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    const slow = three('t3', () => {
      vi.advanceTimersByTime(11);
      return { value: true };
    });
    const r = makeRule({ id: 'R1', model: 'm', condition: cond('t3') });
    const result = await engine([slow], { timeout: { dsl: 10 } }).evaluate([r], makeInput());
    expect(result.pendingRules[0]).toMatchObject({
      reason: 'ERROR',
      detail: 'TIMEOUT: condition exceeded 10 ms',
    });
  });

  it('R25: an exception carrier with a declaring DSL is not in readsUndeclared', async () => {
    const carrier = makeRule({
      id: 'C',
      model: EXCEPTION_MODEL,
      condition: cond('yes'),
      exceptions: [{ kind: 'inhibit', targets: { ids: ['R9'] } }],
    });
    const result = await engine([two('yes', () => true, [])]).evaluate([carrier], makeInput());
    expect(result.readsUndeclared).toEqual([]);
  });

  it('R13: an output with no candidate takes the type and combine of its first pending feeder', async () => {
    const risk = new ValueModel(
      'risk',
      { type: 'enum', combine: 'highestPriority', values: ['low', 'high'] },
      { R1: 'low' },
    );
    const withReads = Object.assign(risk, { listVariables: () => [] as string[] });
    const r = makeRule({ id: 'R1', model: 'risk', output: 'risk', condition: cond('boom') });
    const result = await engine([boom], {}, [withReads]).evaluate([r], makeInput());
    expect(result.outputs['risk']).toEqual({
      name: 'risk',
      type: 'enum',
      combine: 'highestPriority',
      status: 'undetermined',
      contributors: [],
      pending: ['R1'],
    });
    expect(result.outputs['value']).toMatchObject({ status: 'determined', value: 0 });
  });

  it('R6: pending lists each id once, in contribution order', async () => {
    const b1 = makeRule({ id: 'b', version: 1, model: 'm', condition: cond('boom') });
    const b2 = makeRule({ id: 'b', version: 2, model: 'm', condition: cond('boom') });
    const result = await engine([boom]).evaluate([b1, b2], makeInput());
    expect(result.outputs['value']).toMatchObject({ pending: ['b'] });
  });
});

describe('S9: the proofDetail row is decided by the engine, not by the DSL message', () => {
  it('a DSL that throws a message about a promise is still "threw"', async () => {
    const liar = two('liar', () => {
      throw new Error('foo returned a promise');
    });
    const r = makeRule({ id: 'R1', model: 'm', condition: cond('liar') });
    const result = await engine([liar]).evaluate([r], makeInput());
    expect(result.pendingRules[0]).toMatchObject({
      detail: 'DSL_ERROR: foo returned a promise',
      proofDetail: 'DSL_ERROR: condition of R1@1 threw',
    });
  });
});
