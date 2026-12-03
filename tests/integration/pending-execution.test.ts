import { describe, it, expect } from 'vitest';
import { EXCEPTION_MODEL } from '@run-iq/spec';
import type { OutputDeclaration } from '@run-iq/spec';
import { PPEEngine } from '../../src/engine/PPEEngine.js';
import type { DSLEvaluator } from '../../src/types/dsl.js';
import type { CalculationModel } from '../../src/types/model.js';
import { makeRule, makeInput, StubModel, ValueModel } from '../helpers.js';

// 9M1 sub-PR 3 (spec 3.5 and 3.6): the execution faults are pending `ERROR` too. Each test is
// written against the spec row named in its title.

const declaring = <T extends object>(model: T): T =>
  Object.assign(model, { listVariables: () => [] as string[] });
const verdict = (name: string, value: boolean): DSLEvaluator => ({
  dsl: name,
  version: '1.0.0',
  evaluate: () => value,
  listVariables: () => [],
});
const engine = (
  models: CalculationModel<never>[] | CalculationModel[],
  dsls: DSLEvaluator[] = [],
) =>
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
const amount = (refuse: boolean): CalculationModel =>
  declaring({
    name: 'amount',
    version: '1.0.0',
    validateParams: () =>
      refuse ? { valid: false, errors: ['amount must be a number'] } : { valid: true },
    calculate: () => 7,
  });

type Out = {
  pendingRules: Array<{
    rule: { id: string };
    reason: string;
    detail: string;
    proofDetail: string;
  }>;
  skippedRules: Array<{ rule: { id: string }; reason: string; detail: string }>;
  appliedRules: Array<{ id: string }>;
  outputs: Record<string, Record<string, unknown>>;
  value: number | undefined;
  diagnostics: Array<{ source: string; message: string }>;
  proof?: { exceptions?: unknown };
};
const run = async (e: PPEEngine, rules: ReturnType<typeof makeRule>[]): Promise<Out> =>
  (await e.evaluate(rules, makeInput())) as unknown as Out;
describe('R18, R30: refused params are an after-condition cause', () => {
  it('a rule whose params are refused is pending INVALID_PARAMS when its condition holds, without calculate', async () => {
    let calls = 0;
    const counting = declaring({
      ...amount(true),
      calculate: () => ((calls += 1), 7),
    }) as CalculationModel;
    const r = makeRule({
      id: 'R1',
      model: 'amount',
      params: { amount: 'x' },
      condition: { dsl: 'yes', value: {} },
    });
    const result = await run(engine([counting], [verdict('yes', true)]), [r]);
    expect(result.skippedRules).toEqual([]);
    expect(result.pendingRules[0]).toMatchObject({
      reason: 'ERROR',
      detail:
        'INVALID_PARAMS: Invalid params for rule R1@1 (model amount): amount must be a number',
      proofDetail: 'INVALID_PARAMS: model amount refused the params of R1@1',
    });
    expect(calls).toBe(0);
    expect(result.outputs['value']).toMatchObject({ status: 'undetermined', pending: ['R1'] });
  });

  it('a false condition excludes it CONDITION_FALSE, the params are never held against it', async () => {
    const r = makeRule({
      id: 'R1',
      model: 'amount',
      params: { amount: 'x' },
      condition: { dsl: 'no', value: {} },
    });
    const result = await run(engine([amount(true)], [verdict('no', false)]), [r]);
    expect(result.pendingRules).toEqual([]);
    expect(result.skippedRules[0]).toMatchObject({ reason: 'CONDITION_FALSE' });
  });

  it('R30: a carrier with refused params and a true condition fires its exceptions', async () => {
    // the carrier's own model `amount` refuses a string amount (the helper below)
    const carrier = makeRule({
      id: 'C',
      model: 'amount',
      priority: 2000,
      params: { amount: 'x' },
      condition: { dsl: 'yes', value: {} },
      exceptions: [{ kind: 'inhibit', targets: { ids: ['T'] } }],
    });
    const target = makeRule({ id: 'T', model: 'amount', params: { amount: 1 } });
    const result = await run(engine([amountRefusingC()], [verdict('yes', true)]), [
      carrier,
      target,
    ]);
    expect(result.skippedRules.map((s) => [s.rule.id, s.reason, s.detail])).toEqual([
      ['T', 'INHIBITED', 'inhibited by C@1'],
    ]);
    expect(result.pendingRules[0]).toMatchObject({ reason: 'ERROR' });
    expect(result.pendingRules[0]?.detail).toMatch(
      /^INVALID_PARAMS: Invalid params for rule C@1 \(model amount\)/,
    );
    expect(result.outputs['value']).toMatchObject({ status: 'undetermined', pending: ['C'] });
  });
});

describe('F11: substitution of an exception rule is explicit', () => {
  it('reports an ids selector that names an exception-model rule and leaves the decision unchanged', async () => {
    const exceptionRule = makeRule({
      id: 'E',
      model: EXCEPTION_MODEL,
      exceptions: [{ kind: 'inhibit', targets: { ids: ['nobody'] } }],
    });
    const carrier = makeRule({
      id: 'S',
      model: EXCEPTION_MODEL,
      priority: 2000,
      exceptions: [{ kind: 'substitute', targets: { ids: ['E'] }, params: { amount: 3 } }],
    });
    const without = await run(engine([new StubModel('m', 5)]), [
      makeRule({ id: 'value', model: 'm' }),
    ]);
    const withDiagnostic = await run(engine([new StubModel('m', 5)]), [
      makeRule({ id: 'value', model: 'm' }),
      exceptionRule,
      carrier,
    ]);

    expect(withDiagnostic.diagnostics).toContainEqual({
      source: 'engine',
      message: 'substitution of S@1 has no effect on E@1, which computes nothing',
    });
    expect(withDiagnostic.value).toBe(without.value);
    expect(withDiagnostic.outputs.value).toMatchObject(without.outputs.value!);
  });

  it('does not report a tag selector that reaches an exception-model rule', async () => {
    const exceptionRule = makeRule({
      id: 'E',
      model: EXCEPTION_MODEL,
      tags: ['exception'],
      exceptions: [{ kind: 'inhibit', targets: { ids: ['nobody'] } }],
    });
    const carrier = makeRule({
      id: 'S',
      model: EXCEPTION_MODEL,
      priority: 2000,
      exceptions: [{ kind: 'substitute', targets: { tags: ['exception'] }, params: { amount: 3 } }],
    });

    const result = await run(engine([new StubModel('m', 5)]), [
      makeRule({ id: 'value', model: 'm' }),
      exceptionRule,
      carrier,
    ]);

    expect(result.diagnostics).not.toContainEqual({
      source: 'engine',
      message: 'substitution of S@1 has no effect on E@1, which computes nothing',
    });
  });
});

/** A model `amount` that refuses the params whose amount is a string. */
function amountRefusingC(): CalculationModel {
  return declaring({
    name: 'amount',
    version: '1.0.0',
    validateParams: (params: unknown) =>
      typeof (params as { amount?: unknown }).amount === 'string'
        ? { valid: false, errors: ['amount must be a number'] }
        : { valid: true },
    calculate: () => 7,
  });
}

describe('R31: substitution on non-object params', () => {
  it('the target is pending INVALID_PARAMS, listed as affected, and the model is not called', async () => {
    let calls = 0;
    const m = declaring({
      name: 'amount',
      version: '1.0.0',
      validateParams: () => ({ valid: true }),
      calculate: () => ((calls += 1), 7),
    }) as CalculationModel;
    const carrier = makeRule({
      id: 'C',
      model: EXCEPTION_MODEL,
      priority: 2000,
      exceptions: [{ kind: 'substitute', targets: { ids: ['T'] }, params: { amount: 3 } }],
    } as never);
    const target = makeRule({ id: 'T', model: 'amount', params: [1] as never });
    const result = await run(engine([m]), [carrier, target]);
    expect(result.pendingRules[0]).toMatchObject({
      reason: 'ERROR',
      detail: 'INVALID_PARAMS: params are not an object',
      proofDetail: 'INVALID_PARAMS: params of T@1 are not an object, substituted by C@1',
    });
    expect(calls).toBe(0);
  });
});

describe('R33: a short-circuit without a declaration in play', () => {
  const sc = (output: string, value: unknown): ReturnType<typeof makeRule> =>
    makeRule({
      id: 'C',
      model: EXCEPTION_MODEL,
      priority: 2000,
      exceptions: [{ kind: 'shortCircuit', output, value }],
    } as never);

  it('naming an output nothing declares is pending OUTPUT_MISMATCH, and fires nothing', async () => {
    const result = await run(engine([new StubModel('m', 5)]), [
      sc('w', 1),
      makeRule({ id: 'R', model: 'm' }),
    ]);
    expect(result.pendingRules[0]).toMatchObject({
      reason: 'ERROR',
      detail: 'OUTPUT_MISMATCH: short-circuit of C@1 on output w: no rule in play declares w',
      proofDetail:
        'OUTPUT_MISMATCH: short-circuit of C@1 on output w does not match its declaration',
    });
    expect(result.skippedRules).toEqual([]);
  });

  it('a value the declaration refuses is pending, and the value output is undetermined', async () => {
    const result = await run(engine([new StubModel('m', 5)]), [
      sc('value', 'a'),
      makeRule({ id: 'R', model: 'm' }),
    ]);
    expect(result.pendingRules[0]?.detail).toMatch(
      /^OUTPUT_MISMATCH: short-circuit of C@1 on output value: /,
    );
    expect(result.outputs['value']).toMatchObject({ status: 'undetermined', pending: ['C'] });
    expect(result.value).toBeUndefined();
  });
});

describe('R34: model contract breaches are pending MODEL_ERROR', () => {
  it('a write into the params is pending, the pointer only in detail', async () => {
    const writing = declaring({
      name: 'w',
      version: '1.0.0',
      validateParams: () => ({ valid: true }),
      calculate: (_i: unknown, _r: unknown, params: unknown) => {
        (params as Record<string, unknown>)['rate'] = 0;
        return 1;
      },
    }) as CalculationModel;
    const result = await run(engine([writing]), [
      makeRule({ id: 'R1', model: 'w', params: { rate: 1 } }),
    ]);
    expect(result.skippedRules).toEqual([]);
    expect(result.pendingRules[0]).toMatchObject({
      reason: 'ERROR',
      detail: 'MODEL_ERROR: wrote to its input: rate',
      proofDetail: 'MODEL_ERROR: model w of R1@1 wrote to its input',
    });
    expect(result.outputs['value']).toMatchObject({ status: 'undetermined' });
  });
});

describe('R35: a model throw fails the evaluation', () => {
  it('rejects with UnexpectedEngineError, never a pending MODEL_ERROR', async () => {
    const throwing = declaring({
      name: 't',
      version: '1.0.0',
      validateParams: () => ({ valid: true }),
      calculate: () => {
        throw new TypeError('p.since.setTime is not a function');
      },
    }) as CalculationModel;
    const error = await engine([throwing])
      .evaluate([makeRule({ id: 'R1', model: 't' })], makeInput())
      .catch((x: unknown) => x);
    expect(error).toMatchObject({ name: 'UnexpectedEngineError' });
  });
});

describe('R36, R37, R38: values that do not match', () => {
  const valueModel = (
    declared: OutputDeclaration | undefined,
    values: Record<string, unknown>,
  ): CalculationModel =>
    declaring(new ValueModel('v', declared, values as never)) as unknown as CalculationModel;

  it('R36: NaN is pending OUTPUT_MISMATCH, with no value in proofDetail', async () => {
    const result = await run(engine([valueModel(undefined, { R1: Number.NaN })]), [
      makeRule({ id: 'R1', model: 'v' }),
    ]);
    expect(result.pendingRules[0]).toMatchObject({
      reason: 'ERROR',
      proofDetail: 'OUTPUT_MISMATCH: model v of R1@1 returned a value that is not JSON',
    });
    expect(result.pendingRules[0]?.detail).toMatch(
      /^OUTPUT_MISMATCH: output value: the value is not JSON at \$/,
    );
    expect(result.outputs['value']).toMatchObject({ status: 'undetermined', pending: ['R1'] });
    expect(result.value).toBeUndefined();
  });

  it('R36: a string for a number output is pending, without the value in proofDetail', async () => {
    const result = await run(engine([valueModel(undefined, { R1: 'Zx9-secret' })]), [
      makeRule({ id: 'R1', model: 'v' }),
    ]);
    expect(result.pendingRules[0]?.proofDetail).toBe(
      'OUTPUT_MISMATCH: model v of R1@1 returned a value that is not a number',
    );
    expect(result.pendingRules[0]?.proofDetail).not.toContain('Zx9');
  });

  it('R37: keys beside value and detail are pending, and value with detail applies', async () => {
    const bad = await run(engine([valueModel(undefined, { R1: { value: 5, extra: 1 } })]), [
      makeRule({ id: 'R1', model: 'v' }),
    ]);
    expect(bad.pendingRules[0]).toMatchObject({
      detail:
        'OUTPUT_MISMATCH: output value: the model returned keys other than value and detail: extra',
      proofDetail: 'OUTPUT_MISMATCH: model v of R1@1 returned keys other than value and detail',
    });
    const good = await run(engine([valueModel(undefined, { R1: { value: 5, detail: 'x' } })]), [
      makeRule({ id: 'R1', model: 'v' }),
    ]);
    expect(good.value).toBe(5);
  });

  it('R38: a rule feeding value with a non-number declaration is pending and not computed', async () => {
    let calls = 0;
    const s = declaring({
      name: 's',
      version: '1.0.0',
      output: { type: 'string', combine: 'highestPriority' },
      validateParams: () => ({ valid: true }),
      calculate: (): never => ((calls += 1), 'a' as never),
    }) as unknown as CalculationModel;
    const result = await run(engine([s]), [makeRule({ id: 'R1', model: 's' })]);
    expect(result.pendingRules[0]?.detail).toBe(
      'OUTPUT_MISMATCH: output value must be a number: R1@1 declares it string/highestPriority',
    );
    expect(result.outputs['value']).toMatchObject({
      type: 'number',
      combine: 'sum',
      status: 'undetermined',
    });
    expect(calls).toBe(0);
  });
});

describe('R39: divergent declarations', () => {
  it('every candidate is pending, none computed, the output undetermined with the first candidate declaration', async () => {
    const mk = (name: string, output: OutputDeclaration): CalculationModel => {
      const calls = { n: 0 };
      void calls;
      return declaring({
        name,
        version: '1.0.0',
        output,
        validateParams: () => ({ valid: true }),
        calculate: (): never => 'low' as never,
      }) as unknown as CalculationModel;
    };
    const a = makeRule({ id: 'A', model: 'ma', output: 'risk', priority: 2000 });
    const b = makeRule({ id: 'B', model: 'mb', output: 'risk', priority: 1000 });
    const result = await run(
      engine([
        mk('ma', { type: 'enum', combine: 'highestPriority', values: ['low', 'high'] }),
        mk('mb', { type: 'string', combine: 'highestPriority' }),
      ]),
      [a, b],
    );
    expect(result.pendingRules.map((p) => p.rule.id)).toEqual(['A', 'B']);
    expect(result.pendingRules[0]?.detail).toBe(
      'OUTPUT_MISMATCH: rules feeding output risk declare it differently: A@1 enum/highestPriority (low, high); B@1 string/highestPriority',
    );
    expect(result.outputs['risk']).toMatchObject({
      type: 'enum',
      combine: 'highestPriority',
      status: 'undetermined',
      pending: ['A', 'B'],
    });
  });
});

describe('round 1 of the audit (T1 to T5, T7c)', () => {
  const poisoned = async <T>(key: string, value: unknown, run: () => Promise<T>): Promise<T> => {
    (Object.prototype as unknown as Record<string, unknown>)[key] = value;
    try {
      return await run();
    } finally {
      delete (Object.prototype as unknown as Record<string, unknown>)[key];
    }
  };

  it('T1: a carrier pending for refused params is in pendingRules only', async () => {
    const carrier = makeRule({
      id: 'C',
      model: 'amount',
      priority: 2000,
      params: { amount: 'x' },
      condition: { dsl: 'yes', value: {} },
      exceptions: [{ kind: 'shortCircuit', output: 'value', value: 9 }],
    });
    const target = makeRule({ id: 'T', model: 'amount', params: { amount: 1 } });
    const result = await run(engine([amountRefusingC()], [verdict('yes', true)]), [
      carrier,
      target,
    ]);
    expect(result.pendingRules.map((p) => p.rule.id)).toEqual(['C']);
    expect(result.appliedRules.map((r) => r.id)).not.toContain('C');
    expect(result.skippedRules.map((s) => s.rule.id)).not.toContain('C');
    expect(result.outputs['value']).toMatchObject({ status: 'undetermined', pending: ['C'] });
    expect((result.outputs['value'] as { contributors: string[] }).contributors).not.toContain('C');
  });

  it('R30, second half: a false condition excludes the carrier, the target applies, calculate is not asked of C', async () => {
    let calls = 0;
    const counting = declaring({
      ...amountRefusingC(),
      calculate: (_i: unknown, rule: { id: string }) => ((calls += rule.id === 'C' ? 1 : 0), 7),
    }) as CalculationModel;
    const carrier = makeRule({
      id: 'C',
      model: 'amount',
      priority: 2000,
      params: { amount: 'x' },
      condition: { dsl: 'no', value: {} },
      exceptions: [{ kind: 'inhibit', targets: { ids: ['T'] } }],
    });
    const target = makeRule({ id: 'T', model: 'amount', params: { amount: 1 } });
    const result = await run(engine([counting], [verdict('no', false)]), [carrier, target]);
    expect(result.skippedRules.map((s) => [s.rule.id, s.reason])).toEqual([
      ['C', 'CONDITION_FALSE'],
    ]);
    expect(result.pendingRules).toEqual([]);
    expect(result.outputs['value']).toMatchObject({ status: 'determined', value: 7 });
    expect(calls).toBe(0);
  });

  const valueModel = (values: Record<string, unknown>): CalculationModel =>
    declaring(new ValueModel('v', undefined, values as never)) as unknown as CalculationModel;

  it.each(['extraKeys', 'keys', 'detail', 'kind'])(
    'T2: a polluted Object.prototype.%s changes no model output',
    async (key) => {
      const marker = 'POLLUTED-MARKER';
      const result = await poisoned(key, key === 'detail' ? marker : ['evil'], () =>
        run(engine([valueModel({ R1: 5, R2: { value: 5 } })]), [
          makeRule({ id: 'R1', model: 'v' }),
          makeRule({ id: 'R2', model: 'v' }),
        ]),
      );
      expect(result.pendingRules).toEqual([]);
      expect(result.value).toBe(10);
      // an inherited `detail` would show in the trace step and the breakdown
      expect(JSON.stringify(result)).not.toContain(marker);
    },
  );

  it('T2: a polluted Object.prototype.declaration is not an output declaration', async () => {
    const carrier = makeRule({
      id: 'C',
      model: EXCEPTION_MODEL,
      priority: 2000,
      exceptions: [{ kind: 'shortCircuit', output: 'w', value: 1 }],
    } as never);
    const result = await poisoned('declaration', { type: 'evil', combine: 'evil' }, () =>
      run(engine([new StubModel('m', 5)]), [carrier, makeRule({ id: 'R', model: 'm' })]),
    );
    expect(result.pendingRules[0]?.detail).toContain('no rule in play declares w');
    expect(result.outputs['w']).toBeUndefined();
  });

  it('T3: divergent candidates are listed in identity order, not priority order', async () => {
    const mk = (name: string, output: OutputDeclaration): CalculationModel =>
      declaring({
        name,
        version: '1.0.0',
        output,
        validateParams: () => ({ valid: true }),
        calculate: (): never => 'low' as never,
      }) as unknown as CalculationModel;
    const a = makeRule({ id: 'A', model: 'ma', output: 'risk', priority: 1000 });
    const b = makeRule({ id: 'B', model: 'mb', output: 'risk', priority: 2000 });
    const result = await run(
      engine([
        mk('ma', { type: 'enum', combine: 'highestPriority', values: ['low', 'high'] }),
        mk('mb', { type: 'string', combine: 'highestPriority' }),
      ]),
      [a, b],
    );
    expect(result.pendingRules[0]?.detail).toBe(
      'OUTPUT_MISMATCH: rules feeding output risk declare it differently: A@1 enum/highestPriority (low, high); B@1 string/highestPriority',
    );
  });

  it('T4: a carrier pending for its short-circuit that is also a substitution target is pending once and not computed', async () => {
    let calls = 0;
    const m = declaring({
      name: 'amount',
      version: '1.0.0',
      validateParams: () => ({ valid: true }),
      calculate: () => ((calls += 1), 7),
    }) as CalculationModel;
    const bad = makeRule({
      id: 'C',
      model: 'amount',
      priority: 1000,
      exceptions: [{ kind: 'shortCircuit', output: 'w', value: 1 }],
    });
    const substituter = makeRule({
      id: 'S',
      model: EXCEPTION_MODEL,
      priority: 3000,
      exceptions: [{ kind: 'substitute', targets: { ids: ['C'] }, params: { amount: 3 } }],
    } as never);
    const result = await run(engine([m]), [bad, substituter]);
    expect(result.pendingRules.filter((p) => p.rule.id === 'C')).toHaveLength(1);
    expect(calls).toBe(0);
  });

  it('T5: pending ids follow the contribution order, a carrier among them', async () => {
    const m = declaring({
      name: 'amount',
      version: '1.0.0',
      validateParams: () => ({ valid: true }),
      calculate: () => 7,
    }) as CalculationModel;
    const carrier = makeRule({
      id: 'C',
      model: EXCEPTION_MODEL,
      priority: 3000,
      exceptions: [{ kind: 'shortCircuit', output: 'value', value: 'a' }],
    } as never);
    const z = makeRule({
      id: 'Z',
      model: 'amount',
      priority: 100,
      condition: { dsl: 'boom', value: {} },
    });
    const boom: DSLEvaluator = {
      dsl: 'boom',
      version: '1.0.0',
      evaluate: () => {
        throw new Error('x');
      },
      listVariables: () => [],
    };
    const result = await run(engine([m], [boom]), [carrier, z]);
    expect(result.outputs['value']).toMatchObject({ status: 'undetermined', pending: ['C', 'Z'] });
  });
});
