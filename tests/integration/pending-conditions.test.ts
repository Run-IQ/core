import { afterEach, describe, it, expect, vi } from 'vitest';
import { PPEEngine } from '../../src/engine/PPEEngine.js';
import type { DSLEvaluator, TruthResult } from '../../src/types/dsl.js';
import type { PPEEngineConfig } from '../../src/engine/PPEEngine.js';
import { makeRule, makeInput, StubModel } from '../helpers.js';

// 9M1 sub-PR 2 (spec 3.2 to 3.4): validation and condition faults make a rule pending, never
// excluded and never false. Each test is written against the spec row named in its title.

function engine(
  dsls: DSLEvaluator[],
  options: Partial<PPEEngineConfig> = {},
  models = [new StubModel('m', 5)],
): PPEEngine {
  return new PPEEngine({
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
    ...options,
  });
}

const cond = (dsl: string): { dsl: string; value: object } => ({ dsl, value: {} });
const two = (
  evaluate: (e: unknown, c: Record<string, unknown>) => unknown,
  reads?: string[] | (() => string[]),
  name = 't2',
): DSLEvaluator => ({
  dsl: name,
  version: '1.0.0',
  evaluate: evaluate as never,
  ...(reads === undefined
    ? {}
    : { listVariables: typeof reads === 'function' ? reads : () => reads }),
});
const three = (truth: unknown, reads: string[]): DSLEvaluator => ({
  dsl: 't3',
  version: '1.0.0',
  capabilities: { exactDecimals: false, threeValued: true },
  evaluate: () => {
    throw new Error('evaluate must not be called for a three-valued DSL');
  },
  evaluateTruth: () => truth as TruthResult,
  listVariables: () => reads,
});

type Out = {
  readonly pendingRules: ReadonlyArray<{
    reason: string;
    detail: string;
    proofDetail: string;
    missing: readonly string[];
    rule: { id: string };
  }>;
  readonly skippedRules: ReadonlyArray<{ reason: string; detail: string; proofDetail: string }>;
  readonly appliedRules: ReadonlyArray<{ id: string }>;
  readonly outputs: Record<string, Record<string, unknown>>;
  readonly value: number | undefined;
  readonly missingFacts: readonly string[];
  readonly readsUndeclared: readonly string[];
};
const run = async (e: PPEEngine, rules: ReturnType<typeof makeRule>[], data = {}): Promise<Out> =>
  (await e.evaluate(rules, makeInput({ data }))) as unknown as Out;

afterEach(() => {
  vi.useRealTimers();
});

describe('R12, R13: a pending feeder makes its output undetermined', () => {
  it('side by side: all excluded gives determined 0; all pending gives undetermined without a value', async () => {
    const a = makeRule({ id: 'a', model: 'm', condition: cond('f') });
    const b = makeRule({ id: 'b', model: 'm', condition: cond('f') });
    const excluded = await run(engine([two(() => false, undefined, 'f')]), [a, b]);
    expect(excluded.outputs['value']).toEqual({
      name: 'value',
      type: 'number',
      combine: 'sum',
      status: 'determined',
      value: 0,
      contributors: [],
      pending: [],
    });
    const pending = await run(
      engine([
        two(
          () => {
            throw new Error('x');
          },
          undefined,
          'f',
        ),
      ]),
      [a, b],
    );
    expect(pending.outputs['value']).toMatchObject({
      status: 'undetermined',
      contributors: [],
      pending: ['a', 'b'],
    });
    expect(pending.outputs['value']).not.toHaveProperty('value');
    expect(pending.value).toBeUndefined();
  });

  it('a pending rule beside an applied one still leaves the output undetermined', async () => {
    const ok = makeRule({ id: 'ok', model: 'm' });
    const bad = makeRule({ id: 'bad', model: 'm', condition: cond('f') });
    const result = await run(
      engine([
        two(
          () => {
            throw new Error('x');
          },
          undefined,
          'f',
        ),
      ]),
      [ok, bad],
    );
    expect(result.outputs['value']).toMatchObject({
      status: 'undetermined',
      contributors: ['ok'],
      pending: ['bad'],
    });
    expect(result.value).toBeUndefined();
  });
});

describe('R14, R15, R16, R17: validation faults', () => {
  const bad = (extra = {}): ReturnType<typeof makeRule> => ({
    ...makeRule({ id: 'R1', model: 'm', ...extra }),
    checksum: 'x'.repeat(64),
  });

  it('R14: throw is the default and the refusal is a ValidationError before any hook', async () => {
    const beforeEvaluate = vi.fn();
    const onError = vi.fn();
    const e = new PPEEngine({
      plugins: [
        {
          name: 'h',
          version: '1.0.0',
          onInit: (c) => c.modelRegistry.register(new StubModel('m', 5)),
          beforeEvaluate,
          onError,
        },
      ],
      dsls: [],
      strict: false,
    });
    const error = await e.evaluate([bad()], makeInput()).catch((x: unknown) => x);
    expect(error).toMatchObject({
      name: 'ValidationError',
      message: 'Checksum mismatch for rule R1@1',
    });
    expect((error as { reasons: string[] }).reasons).toContain(
      'rules/0 R1@1: checksum does not match its content',
    );
    expect(beforeEvaluate).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it.each(['Skip', 'warn'])('R14: onChecksumMismatch %s is refused at construction', (value) => {
    expect(() => engine([], { onChecksumMismatch: value as never })).toThrow(
      /onChecksumMismatch: must be one of throw, skip/,
    );
  });

  it('R15: skip mode makes the rule pending CHECKSUM_MISMATCH and hides it from hooks', async () => {
    let seen: string[] = [];
    const e = new PPEEngine({
      plugins: [
        {
          name: 'h',
          version: '1.0.0',
          onInit: (c: { modelRegistry: { register(m: StubModel): void } }) =>
            c.modelRegistry.register(new StubModel('m', 5)),
          beforeEvaluate: (input: unknown, rules: ReadonlyArray<{ id: string }>) => {
            seen = rules.map((r) => r.id);
            return { rules, input };
          },
        } as never,
      ],
      dsls: [],
      strict: false,
      onChecksumMismatch: 'skip',
    });
    const result = (await e.evaluate(
      [bad(), makeRule({ id: 'R2', model: 'm' })],
      makeInput(),
    )) as unknown as Out;
    const text = 'CHECKSUM_MISMATCH: checksum of R1@1 does not match its content';
    expect(result.pendingRules[0]).toMatchObject({
      reason: 'ERROR',
      detail: text,
      proofDetail: text,
    });
    expect(result.outputs['value']).toMatchObject({ status: 'undetermined', pending: ['R1'] });
    expect(result.value).toBeUndefined();
    expect(seen).not.toContain('R1');
  });

  it('R16: an invalid date is a ValidationError in throw mode and INVALID_RULE in skip mode', async () => {
    // makeRule seals a checksum, which refuses an invalid date: corrupt the rule afterwards.
    const rule = { ...makeRule({ id: 'R1', model: 'm' }), effectiveFrom: new Date(NaN) };
    const thrown = await engine([])
      .evaluate([rule], makeInput())
      .catch((x: unknown) => x);
    expect(thrown).toMatchObject({ name: 'ValidationError' });
    expect((thrown as { reasons: string[] }).reasons.join('\n')).toMatch(
      /effectiveFrom is an invalid Date/,
    );
    const result = await run(engine([], { onChecksumMismatch: 'skip' }), [rule]);
    expect(result.pendingRules[0]?.reason).toBe('ERROR');
    expect(result.pendingRules[0]?.detail).toMatch(
      /^INVALID_RULE: Invalid rule R1@1: .*\/effectiveFrom is an invalid Date/,
    );
    expect(result.pendingRules[0]?.proofDetail).toBe(
      'INVALID_RULE: rule R1@1 is malformed at /effectiveFrom',
    );
  });

  it.each([5, 'a.b'])('R17: an unreadable output %j is refused in both modes', async (output) => {
    const rule = { ...makeRule({ id: 'R1', model: 'm' }), output: output as never };
    for (const mode of ['throw', 'skip'] as const) {
      const error = await engine([], { onChecksumMismatch: mode })
        .evaluate([rule], makeInput())
        .catch((x: unknown) => x);
      expect(error).toMatchObject({ name: 'ValidationError' });
      const text = (error as { reasons: string[] }).reasons.join('\n');
      expect(text).toContain('R1@1');
      expect(text).toContain('/output');
    }
  });
});

describe('R19, R20, R21, R29: the condition verdict', () => {
  const one = makeRule({ id: 'R1', model: 'm', condition: cond('t2') });

  it('R19: an unregistered DSL is pending DSL_NOT_FOUND', async () => {
    const r = makeRule({ id: 'R1', model: 'm', condition: cond('xdsl') });
    const result = await run(engine([]), [r]);
    expect(result.pendingRules[0]).toMatchObject({
      reason: 'ERROR',
      detail: 'DSL_NOT_FOUND: DSL not found: xdsl',
      proofDetail: 'DSL_NOT_FOUND: condition of R1@1 names DSL xdsl, not registered',
    });
    expect(result.outputs['value']).toMatchObject({ status: 'undetermined' });
  });

  it.each([
    ['false', 'string'],
    [1, 'number'],
    [0, 'number'],
    [{}, 'object'],
    [[], 'array'],
    [null, 'null'],
    [undefined, 'undefined'],
  ])('R20: the verdict %j is pending, named (%s)', async (verdict, type) => {
    const result = await run(engine([two(() => verdict)]), [one]);
    expect(result.pendingRules[0]).toMatchObject({
      reason: 'ERROR',
      detail: `DSL_ERROR: condition returned a non-boolean (${type})`,
      proofDetail: `DSL_ERROR: condition of R1@1 returned a non-boolean (${type})`,
    });
  });

  it('R20: true applies and false is CONDITION_FALSE with its detail (R29)', async () => {
    expect((await run(engine([two(() => true)]), [one])).appliedRules).toHaveLength(1);
    const result = await run(engine([two(() => false)]), [one]);
    expect(result.skippedRules[0]).toEqual({
      ...result.skippedRules[0],
      reason: 'CONDITION_FALSE',
      detail: 'condition evaluated to false',
      proofDetail: 'condition evaluated to false',
    });
  });

  it('R21: a throw is pending DSL_ERROR with the raw message in detail only', async () => {
    const secret = 'Zx9-secret-value';
    const result = await run(
      engine([
        two(() => {
          throw new Error(`value ${secret} is wrong`);
        }),
      ]),
      [one],
      { v: secret },
    );
    expect(result.pendingRules[0]).toMatchObject({
      reason: 'ERROR',
      detail: `DSL_ERROR: value ${secret} is wrong`,
      proofDetail: 'DSL_ERROR: condition of R1@1 threw',
    });
    expect(JSON.stringify(result.pendingRules.map((p) => p.proofDetail))).not.toContain(secret);
  });

  it('R21: a thenable verdict is pending, never awaited', async () => {
    const result = await run(engine([two(() => Promise.resolve(true))]), [one]);
    expect(result.pendingRules[0]?.proofDetail).toBe(
      'DSL_ERROR: condition of R1@1 returned a promise',
    );
  });

  it('R21: a write into the context is pending, caught or not', async () => {
    const result = await run(
      engine([
        two((_e, c) => {
          try {
            c['x'] = 1;
          } catch {
            // the write was refused; the breach is still a fault
          }
          return true;
        }),
      ]),
      [one],
    );
    expect(result.pendingRules[0]?.proofDetail).toBe(
      'DSL_ERROR: condition of R1@1 wrote to its input',
    );
  });
});

describe('R22: TIMEOUT is measured', () => {
  const rule = makeRule({ id: 'R1', model: 'm', condition: cond('slow') });
  const slow = (ms: number, throws = false): DSLEvaluator =>
    two(
      () => {
        vi.advanceTimersByTime(ms);
        if (throws) throw new Error('late');
        return true;
      },
      undefined,
      'slow',
    );

  it('over the limit is pending TIMEOUT, at the limit applies, a throw stays DSL_ERROR', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    const options = { timeout: { dsl: 10 } };
    const over = await run(engine([slow(11)], options), [rule]);
    expect(over.pendingRules[0]).toMatchObject({
      reason: 'ERROR',
      detail: 'TIMEOUT: condition exceeded 10 ms',
      proofDetail: 'TIMEOUT: condition of R1@1 exceeded 10 ms',
    });
    expect((await run(engine([slow(10)], options), [rule])).appliedRules).toHaveLength(1);
    const thrown = await run(engine([slow(11, true)], options), [rule]);
    expect(thrown.pendingRules[0]?.detail).toMatch(/^DSL_ERROR: late/);
  });

  it.each([0, Number.NaN, -1, Number.POSITIVE_INFINITY])(
    'timeout.dsl %s is refused at construction',
    (dsl) => {
      expect(() => engine([], { timeout: { dsl } })).toThrow(/timeout/);
    },
  );
});

const declaring = (): StubModel[] => [
  Object.assign(new StubModel('m', 5), { listVariables: () => [] }),
];

describe('R23, R24, R28: absent reads', () => {
  it('R23: a two-valued DSL with an absent declared read is never called', async () => {
    const spy = vi.fn(
      (_e: unknown, c: Record<string, unknown>) => ((c['revenue'] ?? null) as number) < 1000,
    );
    const r = makeRule({ id: 'R1', model: 'm', condition: cond('t2') });
    const result = await run(engine([two(spy, ['/revenue'])], {}, declaring()), [r]);
    expect(spy).not.toHaveBeenCalled();
    expect(result.pendingRules[0]).toMatchObject({
      reason: 'UNDETERMINED',
      missing: ['/revenue'],
      detail: 'condition reads /revenue, absent',
      proofDetail: 'condition reads /revenue, absent',
    });
    expect(result.appliedRules).toEqual([]);
    expect(result.outputs['value']).toMatchObject({ status: 'undetermined' });
    expect(result.missingFacts).toEqual(['/revenue']);
  });

  it('R23: a DSL that lists no read (a var with a default) is evaluated', async () => {
    const r = makeRule({ id: 'R1', model: 'm', condition: cond('t2') });
    expect((await run(engine([two(() => true, [])]), [r])).appliedRules).toHaveLength(1);
  });

  const t3rule = makeRule({ id: 'R1', model: 'm', condition: cond('t3') });
  const reads = ['/revenue', '/age'];

  it('R24: unknown is pending with the absent reads', async () => {
    const result = await run(engine([three({ value: 'unknown' }, reads)]), [t3rule], { age: 40 });
    expect(result.pendingRules[0]).toMatchObject({
      reason: 'UNDETERMINED',
      missing: ['/revenue'],
      detail: 'condition is unknown; absent: /revenue',
      proofDetail: 'condition is unknown; absent: /revenue',
    });
  });

  it('R24: false is CONDITION_FALSE and keeps the absent reads in missingFacts', async () => {
    const result = await run(engine([three({ value: false }, reads)]), [t3rule], { age: 40 });
    expect(result.skippedRules[0]).toMatchObject({
      reason: 'CONDITION_FALSE',
      detail: 'condition evaluated to false',
    });
    expect(result.missingFacts).toEqual(['/revenue']);
  });

  it('R24: true applies', async () => {
    const result = await run(engine([three({ value: true }, reads)]), [t3rule], { age: 40 });
    expect(result.appliedRules).toHaveLength(1);
  });

  it.each([
    [true],
    [{ value: 'maybe' }],
    [{ value: true, extra: 1 }],
    [{ value: true, boundedReads: ['/$outputs/x'] }],
  ])('R24: the malformed truth result %j is pending DSL_ERROR', async (truth) => {
    const result = await run(engine([three(truth, reads)]), [t3rule], { age: 40, revenue: 1 });
    expect(result.pendingRules[0]).toMatchObject({
      reason: 'ERROR',
      proofDetail: 'DSL_ERROR: condition of R1@1 returned a malformed truth result',
    });
    expect(result.pendingRules[0]?.detail).toMatch(
      /^DSL_ERROR: condition returned a malformed truth result: /,
    );
  });

  it('R28: output reads are absent before strata', async () => {
    const r = makeRule({ id: 'R1', model: 'm', condition: cond('t2') });
    const result = await run(engine([two(() => true, ['/$outputs/risk'])], {}, declaring()), [r]);
    expect(result.pendingRules[0]).toMatchObject({
      reason: 'UNDETERMINED',
      missing: ['/$outputs/risk'],
    });
    expect(result.missingFacts).toEqual(['/$outputs/risk']);
    const t3 = makeRule({ id: 'R1', model: 'm', condition: cond('t3') });
    const falsy = await run(engine([three({ value: false }, ['/$outputs/risk'])]), [t3]);
    expect(falsy.skippedRules[0]?.reason).toBe('CONDITION_FALSE');
  });
});

describe('R26, R27: reads that can never be satisfied', () => {
  it.each([
    ['/$params/rate', '/$params'],
    ['/$foo', '/$foo'],
    ['/$item/age', '/$item'],
  ])('R26: a condition read %s is pending INVALID_RULE', async (read, root) => {
    const spy = vi.fn(() => true);
    const r = makeRule({ id: 'R1', model: 'm', condition: cond('t2') });
    const result = await run(engine([two(spy, [read as string])]), [r]);
    const text = `INVALID_RULE: reads ${root}, not available`;
    expect(result.pendingRules[0]).toMatchObject({
      reason: 'ERROR',
      detail: text,
      proofDetail: text,
    });
    expect(result.missingFacts).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
  });

  it('R26: a model read of /$ref is pending INVALID_RULE', async () => {
    const m = Object.assign(new StubModel('rm', 5), { listVariables: () => ['/$ref'] });
    const r = makeRule({ id: 'R1', model: 'rm' });
    const result = await run(engine([], {}, [m]), [r]);
    expect(result.pendingRules[0]?.detail).toBe('INVALID_RULE: reads /$ref, not available');
  });

  it('R27: an index - is pending INVALID_RULE, not unknown reads', async () => {
    const r = makeRule({ id: 'R1', model: 'm', condition: cond('t2') });
    const result = await run(engine([two(() => true, ['/children/-'])]), [r]);
    const text = "INVALID_RULE: reads /children/-, '-' is not an index";
    expect(result.pendingRules[0]).toMatchObject({ detail: text, proofDetail: text });
    expect(result.readsUndeclared).toEqual([]);
    const empty = await run(engine([two(() => true, [''])]), [r]);
    expect(empty.readsUndeclared).toEqual(['R1@1']);
    expect(empty.appliedRules).toHaveLength(1);
  });
});

describe('R25: unknown reads', () => {
  const r = makeRule({ id: 'R1', model: 'm', condition: cond('t2') });

  it('a DSL without listVariables is in readsUndeclared and evaluated', async () => {
    const result = await run(engine([two(() => true)]), [r]);
    expect(result.appliedRules).toHaveLength(1);
    expect(result.readsUndeclared).toEqual(['R1@1']);
  });

  it('a declaring DSL and a model without listVariables is in readsUndeclared; with one it is not', async () => {
    const declaring = two(() => true, []);
    expect((await run(engine([declaring]), [r])).readsUndeclared).toEqual(['R1@1']);
    const declared = Object.assign(new StubModel('m', 5), { listVariables: () => [] });
    expect((await run(engine([declaring], {}, [declared]), [r])).readsUndeclared).toEqual([]);
  });
});
