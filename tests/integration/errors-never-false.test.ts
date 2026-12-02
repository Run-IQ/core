import { describe, it, expect, vi, afterEach } from 'vitest';
import { ERROR_CAUSES } from '@run-iq/spec';
import { PPEEngine } from '../../src/engine/PPEEngine.js';
import type { PPEEngineConfig } from '../../src/engine/PPEEngine.js';
import type { DSLEvaluator } from '../../src/types/dsl.js';
import { makeRule, makeInput, StubModel } from '../helpers.js';

// 9M1 R50: one case per ERROR cause 9M1 can produce. Each asserts together that the rule is pending
// ERROR with the cause first in `detail` and `proofDetail`, that it is in no other list, that the
// output it feeds is undetermined without a value, and that `result.value` is undefined.

const PRODUCED = ['DSL_ERROR', 'TIMEOUT', 'DSL_NOT_FOUND', 'CHECKSUM_MISMATCH', 'INVALID_RULE'];
const LATER: Record<string, string> = {
  INVALID_PARAMS: '9M1 sub-PR 3',
  MODEL_ERROR: '9M1 sub-PR 3',
  OUTPUT_MISMATCH: '9M1 sub-PR 3',
  NOT_A_COLLECTION: '9N',
  TEMPORAL_OVERLAP: '9N',
  INVALID_ORDER_VALUE: '9N',
  INVALID_GROUP_VALUE: '9N',
  TZDATA_UNKNOWN: '12A',
  FUEL_EXHAUSTED: '12A',
};

const dsl = (name: string, evaluate: () => unknown, reads?: string[]): DSLEvaluator => ({
  dsl: name,
  version: '1.0.0',
  evaluate: evaluate as never,
  ...(reads ? { listVariables: () => reads } : {}),
});
const engine = (dsls: DSLEvaluator[], extra: Partial<PPEEngineConfig> = {}): PPEEngine =>
  new PPEEngine({
    plugins: [
      {
        name: 'h',
        version: '1.0.0',
        onInit: (c) => c.modelRegistry.register(new StubModel('m', 5)),
      },
    ],
    dsls,
    strict: false,
    ...extra,
  });
const cond = (name: string): { dsl: string; value: object } => ({ dsl: name, value: {} });

afterEach(() => {
  vi.useRealTimers();
});

const cases: Array<[string, () => Promise<unknown>]> = [
  [
    'DSL_ERROR',
    () =>
      engine([
        dsl('d', () => {
          throw new Error('boom');
        }),
      ]).evaluate([makeRule({ id: 'R1', model: 'm', condition: cond('d') })], makeInput()),
  ],
  [
    'TIMEOUT',
    () => {
      vi.useFakeTimers({ toFake: ['performance'] });
      return engine(
        [
          dsl('d', () => {
            vi.advanceTimersByTime(11);
            return true;
          }),
        ],
        { timeout: { dsl: 10 } },
      ).evaluate([makeRule({ id: 'R1', model: 'm', condition: cond('d') })], makeInput());
    },
  ],
  [
    'DSL_NOT_FOUND',
    () =>
      engine([]).evaluate(
        [makeRule({ id: 'R1', model: 'm', condition: cond('nope') })],
        makeInput(),
      ),
  ],
  [
    'CHECKSUM_MISMATCH',
    () =>
      engine([], { onChecksumMismatch: 'skip' }).evaluate(
        [{ ...makeRule({ id: 'R1', model: 'm' }), checksum: 'x'.repeat(64) }],
        makeInput(),
      ),
  ],
  [
    'INVALID_RULE',
    () =>
      engine([dsl('d', () => true, ['/$foo'])]).evaluate(
        [makeRule({ id: 'R1', model: 'm', condition: cond('d') })],
        makeInput(),
      ),
  ],
];

describe('R50: an ERROR cause is never a false condition', () => {
  it.each(cases)('%s', async (cause, go) => {
    const result = (await go()) as {
      pendingRules: Array<{
        reason: string;
        detail: string;
        proofDetail: string;
        rule: { id: string };
      }>;
      skippedRules: unknown[];
      appliedRules: unknown[];
      outputs: Record<string, Record<string, unknown>>;
      value: number | undefined;
    };
    expect(result.pendingRules).toHaveLength(1);
    expect(result.pendingRules[0]?.reason).toBe('ERROR');
    expect(result.pendingRules[0]?.detail.startsWith(`${cause}:`)).toBe(true);
    expect(result.pendingRules[0]?.proofDetail.startsWith(`${cause}:`)).toBe(true);
    expect(result.skippedRules).toEqual([]);
    expect(result.appliedRules).toEqual([]);
    expect(result.outputs['value']).toMatchObject({ status: 'undetermined', pending: ['R1'] });
    expect(result.outputs['value']).not.toHaveProperty('value');
    expect(result.value).toBeUndefined();
  });

  it('every cause of ERROR_CAUSES is produced here or listed with its owning task', () => {
    const known = new Set([...PRODUCED, ...Object.keys(LATER)]);
    expect([...ERROR_CAUSES].filter((c) => !known.has(c))).toEqual([]);
    expect(cases.map(([c]) => c).sort()).toEqual([...PRODUCED].sort());
  });
});
