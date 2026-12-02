import { afterEach, describe, it, expect, vi } from 'vitest';
import { EXCEPTION_MODEL } from '@run-iq/spec';
import { PPEEngine } from '../../src/engine/PPEEngine.js';
import type { DSLEvaluator } from '../../src/types/dsl.js';
import { makeRule, makeInput, StubModel } from '../helpers.js';

// 9M1 R5 (with MC1), R6 and R7: a rule is in exactly one state, an output says whether it is
// determined, and `result.value` follows `outputs.value`.

const KINDS = [
  'applied',
  'conditionFalse',
  'tagMismatch',
  'inactiveDate',
  'dslError',
  'dslNotFound',
  'absentRead',
  'nonBoolean',
  'timeout',
  'badChecksum',
  'invalidWindow',
  'inhibited',
  'carrier',
  'pluginSkipped',
] as const;

const dsls: DSLEvaluator[] = [
  { dsl: 'yes', version: '1.0.0', evaluate: () => true, listVariables: () => [] },
  { dsl: 'no', version: '1.0.0', evaluate: () => false, listVariables: () => [] },
  {
    dsl: 'boom',
    version: '1.0.0',
    evaluate: () => {
      throw new Error('boom');
    },
    listVariables: () => [],
  },
  { dsl: 'odd', version: '1.0.0', evaluate: () => 'true' as never, listVariables: () => [] },
  { dsl: 'reads', version: '1.0.0', evaluate: () => true, listVariables: () => ['/missing'] },
  {
    dsl: 'slow',
    version: '1.0.0',
    evaluate: () => {
      vi.advanceTimersByTime(11);
      return true;
    },
    listVariables: () => [],
  },
];

/** A small seeded generator (mulberry32): the same seed gives the same rule set. */
const seeded = (seed: number): (() => number) => {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const rulesFor = (kinds: readonly (typeof KINDS)[number][]): ReturnType<typeof makeRule>[] =>
  kinds.map((kind, index) => {
    const base = { id: `r${index}`, model: 'm', priority: 1000 + index };
    switch (kind) {
      case 'timeout':
        return makeRule({ ...base, condition: { dsl: 'slow', value: {} } });
      case 'badChecksum':
        return { ...makeRule(base), checksum: 'x'.repeat(64) };
      case 'invalidWindow':
        // makeRule seals a checksum, which refuses an invalid date: corrupt the rule afterwards.
        return {
          ...makeRule(base),
          timeZone: 'Europe/Paris',
          effectiveFrom: '2025-01-01',
        } as never;
      case 'inhibited':
        return makeRule({ ...base, id: `inh${index}` });
      case 'carrier':
        return makeRule({
          id: `car${index}`,
          model: EXCEPTION_MODEL,
          priority: 9000,
          exceptions: [{ kind: 'inhibit', targets: { ids: [`inh${index + 1}`] } }],
        });
      case 'pluginSkipped':
        return makeRule({ ...base, id: `ps${index}` });
      case 'applied':
        return makeRule({ ...base, condition: { dsl: 'yes', value: {} } });
      case 'conditionFalse':
        return makeRule({ ...base, condition: { dsl: 'no', value: {} } });
      case 'tagMismatch':
        return makeRule({ ...base, tags: ['other'] });
      case 'inactiveDate':
        return makeRule({ ...base, effectiveFrom: new Date('2090-01-01') });
      case 'dslError':
        return makeRule({ ...base, condition: { dsl: 'boom', value: {} } });
      case 'dslNotFound':
        return makeRule({ ...base, condition: { dsl: 'ghost', value: {} } });
      case 'absentRead':
        return makeRule({ ...base, condition: { dsl: 'reads', value: {} } });
      case 'nonBoolean':
        return makeRule({ ...base, condition: { dsl: 'odd', value: {} } });
    }
  });

const ADDED = makeRule({ id: 'hook-added', model: 'm', priority: 50 });

/** A plugin hook: it skips the rules named `ps...` as a plugin and adds one rule of its own. */
const hook = (input: unknown, rules: ReadonlyArray<{ id: string }>): unknown => ({
  input,
  rules: [...rules.filter((rule) => !rule.id.startsWith('ps')), ADDED],
  skipped: rules
    .filter((rule) => rule.id.startsWith('ps'))
    .map((rule) => ({ rule, reason: 'PLUGIN', detail: 'by the plugin' })),
});

const engine = (property = false): PPEEngine =>
  new PPEEngine({
    plugins: [
      {
        name: 'h',
        version: '1.0.0',
        onInit: (c: { modelRegistry: { register(m: StubModel): void } }) =>
          c.modelRegistry.register(
            Object.assign(new StubModel('m', 5), { listVariables: () => [] }),
          ),
        ...(property ? { beforeEvaluate: hook } : {}),
      } as never,
    ],
    dsls,
    strict: false,
    ...(property ? { onChecksumMismatch: 'skip', timeout: { dsl: 10 } } : {}),
  });

type Labelled = { id: string; version: number };
type Result = {
  appliedRules: Labelled[];
  skippedRules: Array<{ rule: Labelled; reason: string }>;
  pendingRules: Array<{ rule: Labelled }>;
  outputs: Record<string, Record<string, unknown>>;
  value: number | undefined;
};
const label = (r: Labelled): string => `${r.id}@${r.version}`;

afterEach(() => {
  vi.useRealTimers();
});

describe('R5, MC1: every rule is in exactly one state', () => {
  it('500 seeded rule sets: the three label sets are disjoint and cover the given rules', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    const random = seeded(20261202);
    const e = engine(true);
    for (let round = 0; round < 500; round += 1) {
      const count = 1 + Math.floor(random() * 6);
      const kinds = Array.from(
        { length: count },
        () => KINDS[Math.floor(random() * KINDS.length)]!,
      );
      const rules = rulesFor(kinds);
      const result = (await e.evaluate(
        rules,
        makeInput({ meta: { tenantId: 't', effectiveDate: '2025-01-01', tags: ['x'] } }),
      )) as unknown as Result;
      const applied = result.appliedRules.map(label);
      const skipped = result.skippedRules.map((s) => label(s.rule));
      const pending = result.pendingRules.map((p) => label(p.rule));
      const all = [...applied, ...skipped, ...pending];
      expect(new Set(all).size, `round ${round} ${kinds.join(',')}`).toBe(all.length);
      // the given rules and the rule a hook added, each in exactly one list
      expect([...all].sort()).toEqual([...rules.map(label), label(ADDED)].sort());
      for (const s of result.skippedRules) {
        expect(
          ['DSL_ERROR', 'DSL_NOT_FOUND', 'INVALID_RULE', 'CHECKSUM_MISMATCH', 'OUTPUT_MISMATCH'],
          `round ${round}: ${s.reason} written as an exclusion`,
        ).not.toContain(s.reason);
      }
    }
  });
});

describe('R6: an undetermined output', () => {
  it('lists its pending feeders in contribution order, keeps the applied contributors, has no value key', async () => {
    const a = makeRule({ id: 'a', model: 'm', priority: 2000 });
    const b = makeRule({
      id: 'b',
      model: 'm',
      priority: 1000,
      condition: { dsl: 'boom', value: {} },
    });
    const c = makeRule({
      id: 'c',
      model: 'm',
      priority: 3000,
      condition: { dsl: 'boom', value: {} },
    });
    const result = (await engine().evaluate([a, b, c], makeInput())) as unknown as Result;
    const output = result.outputs['value']!;
    expect(output).toMatchObject({
      status: 'undetermined',
      contributors: ['a'],
      pending: ['c', 'b'],
    });
    expect(Object.hasOwn(output, 'value')).toBe(false);
  });
});

describe('R7: result.value follows outputs.value', () => {
  it('is undefined when the value output is undetermined, and the sum when determined', async () => {
    const pending = makeRule({ id: 'p', model: 'm', condition: { dsl: 'reads', value: {} } });
    const undetermined = (await engine().evaluate([pending], makeInput())) as unknown as Result;
    expect(undetermined.outputs['value']).toMatchObject({ status: 'undetermined' });
    expect(undetermined.value).toBeUndefined();
    const ok = (await engine().evaluate(
      [makeRule({ id: 'a', model: 'm' })],
      makeInput(),
    )) as unknown as Result;
    expect(ok.value).toBe(5);
    expect(ok.value).toBe(ok.outputs['value']?.['value']);
  });
});

describe('section 8 ruling 20: absent dimensions are undetermined', () => {
  it('does not treat a missing input dimension as a mismatch or a match', async () => {
    const result = await engine().evaluate(
      [makeRule({ id: 'country', model: 'm', dimensions: { country: 'FR' } })],
      makeInput({ meta: { tenantId: 't', effectiveDate: '2025-01-01' } }),
    );

    expect(result.pendingRules[0]).toMatchObject({
      reason: 'UNDETERMINED',
      missing: ['/$dimensions/country'],
    });
    expect(result.missingFacts).toEqual(['/$dimensions/country']);
    expect(result.outputs.value).toMatchObject({ status: 'undetermined', pending: ['country'] });
  });
});
