import { describe, it, expect, vi, afterEach } from 'vitest';
import { ERROR_CAUSES, EXCEPTION_MODEL } from '@run-iq/spec';
import { PPEEngine } from '../../src/engine/PPEEngine.js';
import type { PPEEngineConfig } from '../../src/engine/PPEEngine.js';
import type { DSLEvaluator } from '../../src/types/dsl.js';
import type { CalculationModel } from '../../src/types/model.js';
import { makeRule, makeInput, StubModel } from '../helpers.js';

// 9M1 R50, MC2 and MC5: the error matrix. One case for each way the engine can make a rule pending
// `ERROR`, each asserting together that the rule is pending with the cause first in `detail` and
// `proofDetail`, that it is in no other list, that the output it feeds is undetermined without a
// value, and that `result.value` is undefined when that output is `value`. The same matrix runs
// again with a distinctive value in every field of the input, and no `proofDetail` may hold it.

const SECRET = 'Zx9-secret-value';
const INPUT_MARKERS = [SECRET, 'test-request-001', '2025-01-01T00:00:00.000Z'];

function assertProofTextsDoNotContainInput(texts: readonly string[]): void {
  const serialized = JSON.stringify(texts);
  for (const marker of INPUT_MARKERS) {
    if (serialized.includes(marker)) {
      throw new Error(`proof text contains input marker ${marker}`);
    }
  }
}

type Out = {
  pendingRules: ReadonlyArray<{
    rule: { id: string };
    reason: string;
    detail: string;
    proofDetail: string;
  }>;
  skippedRules: ReadonlyArray<{ rule: { id: string } }>;
  appliedRules: ReadonlyArray<{ id: string }>;
  outputs: Record<string, Record<string, unknown>>;
  value: number | undefined;
  missingFacts: readonly string[];
};

/** The causes this task produces, each with the cases that show it. */
const PRODUCED = [
  'DSL_ERROR',
  'TIMEOUT',
  'DSL_NOT_FOUND',
  'INVALID_PARAMS',
  'CHECKSUM_MISMATCH',
  'INVALID_RULE',
  'MODEL_ERROR',
  'OUTPUT_MISMATCH',
];
/** The causes spec lists that nothing produces yet, with the task that will. */
const LATER: Record<string, string> = {
  NOT_A_COLLECTION: '9R1',
  INVALID_ORDER_VALUE: '9R2',
  TEMPORAL_OVERLAP: '9S1',
  INVALID_GROUP_VALUE: '9S3',
  TZDATA_UNKNOWN: '9P',
  FUEL_EXHAUSTED: 'phase 3',
};

const declaring = <T extends object>(model: T): T =>
  Object.assign(model, { listVariables: () => [] as string[] });
const dsl = (name: string, evaluate: () => unknown, reads: string[] = []): DSLEvaluator => ({
  dsl: name,
  version: '1.0.0',
  evaluate: evaluate as never,
  listVariables: () => reads,
});
const build = (
  models: CalculationModel[],
  dsls: DSLEvaluator[] = [],
  extra: Partial<PPEEngineConfig> = {},
): PPEEngine =>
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
    ...extra,
  });
const cond = (name: string): { dsl: string; value: object } => ({ dsl: name, value: {} });
const stub = (): CalculationModel => declaring(new StubModel('m', 5)) as CalculationModel;

/** The input of a case: with `secret`, every field of it holds the distinctive value. */
const inputOf = (secret: boolean) =>
  secret
    ? makeInput({
        meta: {
          tenantId: SECRET,
          effectiveDate: new Date('2025-01-01T00:00:00.000Z'),
          tags: [SECRET],
          dimensions: { [SECRET]: SECRET },
        },
        data: { [SECRET]: SECRET, amount: SECRET, list: [SECRET], nested: { [SECRET]: SECRET } },
      })
    : makeInput({ meta: { tenantId: 'tenant-1', effectiveDate: '2025-01-01' } });

interface Case {
  readonly cause: string;
  readonly name: string;
  /** The output expected undetermined, or `null` when the fault marks no known output. */
  readonly fed: string | null;
  readonly run: (secret: boolean) => Promise<unknown>;
}

const slow = (ms: number): void => {
  vi.advanceTimersByTime(ms);
};

const CASES: Case[] = [
  {
    cause: 'DSL_ERROR',
    name: 'a DSL that throws',
    fed: 'value',
    run: (secret) =>
      build(
        [stub()],
        [
          dsl('d', () => {
            throw new Error(`value ${secret ? SECRET : 'x'} is wrong`);
          }),
        ],
      ).evaluate([makeRule({ id: 'R1', model: 'm', condition: cond('d') })], inputOf(secret)),
  },
  {
    cause: 'DSL_ERROR',
    name: 'a verdict that is not a boolean',
    fed: 'value',
    run: (secret) =>
      build([stub()], [dsl('d', () => 'false')]).evaluate(
        [makeRule({ id: 'R1', model: 'm', condition: cond('d') })],
        inputOf(secret),
      ),
  },
  {
    cause: 'TIMEOUT',
    name: 'a DSL that answers past timeout.dsl',
    fed: 'value',
    run: (secret) => {
      vi.useFakeTimers({ toFake: ['performance'] });
      return build(
        [stub()],
        [
          dsl('d', () => {
            slow(11);
            return true;
          }),
        ],
        { timeout: { dsl: 10 } },
      ).evaluate([makeRule({ id: 'R1', model: 'm', condition: cond('d') })], inputOf(secret));
    },
  },
  {
    cause: 'DSL_NOT_FOUND',
    name: 'a DSL that is not registered',
    fed: 'value',
    run: (secret) =>
      build([stub()]).evaluate(
        [makeRule({ id: 'R1', model: 'm', condition: cond('nope') })],
        inputOf(secret),
      ),
  },
  {
    cause: 'INVALID_PARAMS',
    name: 'params the model refuses',
    fed: 'value',
    run: (secret) =>
      build([
        declaring({
          name: 'm',
          version: '1.0.0',
          validateParams: () => ({ valid: false, errors: [secret ? SECRET : 'bad'] }),
          calculate: () => 5,
        }) as CalculationModel,
      ]).evaluate([makeRule({ id: 'R1', model: 'm', params: { a: 1 } })], inputOf(secret)),
  },
  {
    cause: 'CHECKSUM_MISMATCH',
    name: 'a rule with a bad checksum in skip mode',
    fed: 'value',
    run: (secret) =>
      build([stub()], [], { onChecksumMismatch: 'skip' }).evaluate(
        [{ ...makeRule({ id: 'R1', model: 'm' }), checksum: 'x'.repeat(64) }],
        inputOf(secret),
      ),
  },
  {
    cause: 'INVALID_RULE',
    name: 'a rule with an invalid date in skip mode',
    fed: 'value',
    run: (secret) =>
      build([stub()], [], { onChecksumMismatch: 'skip' }).evaluate(
        [{ ...makeRule({ id: 'R1', model: 'm' }), effectiveFrom: new Date(Number.NaN) }],
        inputOf(secret),
      ),
  },
  {
    cause: 'INVALID_RULE',
    name: 'a condition that reads a variable that is not available',
    fed: 'value',
    run: (secret) =>
      build([stub()], [dsl('d', () => true, ['/$foo'])]).evaluate(
        [makeRule({ id: 'R1', model: 'm', condition: cond('d') })],
        inputOf(secret),
      ),
  },
  {
    cause: 'MODEL_ERROR',
    name: 'a model that writes into its input',
    fed: 'value',
    run: (secret) =>
      build([
        declaring({
          name: 'm',
          version: '1.0.0',
          validateParams: () => ({ valid: true }),
          calculate: (_i: unknown, _r: unknown, params: unknown) => {
            (params as Record<string, unknown>)['rate'] = secret ? SECRET : 0;
            return 5;
          },
        }) as CalculationModel,
      ]).evaluate([makeRule({ id: 'R1', model: 'm', params: { rate: 1 } })], inputOf(secret)),
  },
  {
    cause: 'OUTPUT_MISMATCH',
    name: 'a model that returns NaN',
    fed: 'value',
    run: (secret) =>
      build([
        declaring({
          name: 'm',
          version: '1.0.0',
          validateParams: () => ({ valid: true }),
          calculate: () => Number.NaN,
        }) as CalculationModel,
      ]).evaluate([makeRule({ id: 'R1', model: 'm' })], inputOf(secret)),
  },
  {
    cause: 'OUTPUT_MISMATCH',
    name: 'a value feeder whose model declares a string',
    fed: 'value',
    run: (secret) =>
      build([
        declaring({
          name: 'm',
          version: '1.0.0',
          output: { type: 'string', combine: 'highestPriority' },
          validateParams: () => ({ valid: true }),
          calculate: () => (secret ? SECRET : 'a'),
        }) as unknown as CalculationModel,
      ]).evaluate([makeRule({ id: 'R1', model: 'm' })], inputOf(secret)),
  },
  {
    cause: 'OUTPUT_MISMATCH',
    name: 'a short circuit without an output declaration',
    fed: null,
    run: (secret) =>
      build([stub()]).evaluate(
        [
          makeRule({
            id: 'R1',
            model: EXCEPTION_MODEL,
            exceptions: [{ kind: 'shortCircuit', output: 'w', value: secret ? SECRET : 1 }],
          }) as never,
        ],
        inputOf(secret),
      ),
  },
];

afterEach(() => {
  vi.useRealTimers();
});

describe('R50: an ERROR cause is never a false condition', () => {
  it.each(CASES.map((c) => [`${c.cause}: ${c.name}`, c] as const))('%s', async (_title, c) => {
    const result = (await c.run(false)) as Out;
    const entry = result.pendingRules.find((p) => p.rule.id === 'R1');
    expect(entry, 'the rule is pending').toBeDefined();
    expect(entry?.reason).toBe('ERROR');
    expect(entry?.detail.startsWith(`${c.cause}:`)).toBe(true);
    expect(entry?.proofDetail.startsWith(`${c.cause}:`)).toBe(true);
    // in no other list
    expect(result.skippedRules.map((s) => s.rule.id)).not.toContain('R1');
    expect(result.appliedRules.map((r) => r.id)).not.toContain('R1');
    if (c.fed !== null) {
      expect(result.outputs[c.fed]).toMatchObject({ status: 'undetermined' });
      expect(result.outputs[c.fed]).not.toHaveProperty('value');
      expect((result.outputs[c.fed] as { pending: string[] }).pending).toContain('R1');
      if (c.fed === 'value') expect(result.value).toBeUndefined();
    } else {
      // no declaration is known: the output is absent and the pending entry is the only trace
      expect(result.outputs['w']).toBeUndefined();
    }
  });
});

describe('MC2: every cause of ERROR_CAUSES is produced here or listed with its task', () => {
  it('fails when spec adds a cause that is in neither list', () => {
    const known = new Set([...PRODUCED, ...Object.keys(LATER)]);
    expect([...ERROR_CAUSES].filter((cause) => !known.has(cause))).toEqual([]);
    // and nothing is listed that spec does not have
    expect(
      [...known].filter((cause) => !(ERROR_CAUSES as readonly string[]).includes(cause)),
    ).toEqual([]);
    // every produced cause has a case
    expect([...new Set(CASES.map((c) => c.cause))].sort()).toEqual([...PRODUCED].sort());
  });
});

describe('MC5: no input value in a proof text', () => {
  it('the whole matrix, run on inputs that hold the distinctive value everywhere', async () => {
    const texts: string[] = [];
    let rawDetail = '';
    for (const c of CASES) {
      vi.useRealTimers();
      const result = (await c.run(true)) as Out;
      for (const entry of result.pendingRules) {
        texts.push(entry.proofDetail);
        if (c.cause === 'DSL_ERROR' && c.name === 'a DSL that throws') {
          rawDetail = entry.detail;
        }
      }
      // the skips the engine writes carry no input value either
      for (const skip of result.skippedRules as unknown as Array<{ proofDetail?: string }>) {
        if (skip.proofDetail !== undefined) texts.push(skip.proofDetail);
      }
    }
    expect(texts.length).toBeGreaterThanOrEqual(CASES.length);
    expect(rawDetail).toContain(SECRET);
    assertProofTextsDoNotContainInput(texts);
  });
});

describe('R35 and R46: evaluation faults and missing facts stay distinct', () => {
  it('fails the whole evaluation when a model throws its own error', async () => {
    await expect(
      build([
        declaring({
          name: 'm',
          version: '1.0.0',
          validateParams: () => ({ valid: true }),
          calculate: () => {
            throw new Error('model own throw');
          },
        }) as CalculationModel,
      ]).evaluate([makeRule({ id: 'R1', model: 'm' })], inputOf(false)),
    ).rejects.toThrow('model own throw');
  });

  it('does not report an unavailable variable as a missing fact', async () => {
    const result = (await build([stub()], [dsl('d', () => true, ['/$foo'])]).evaluate(
      [makeRule({ id: 'R1', model: 'm', condition: cond('d') })],
      inputOf(false),
    )) as unknown as Out;

    expect(result.pendingRules[0]).toMatchObject({ reason: 'ERROR', missing: [] });
    expect(result.missingFacts).toEqual([]);
  });
});

describe('MC5: the proof-detail check rejects a planted input leak', () => {
  it('fails when a proof text is built with the distinctive input value', () => {
    expect(() => assertProofTextsDoNotContainInput([`MODEL_ERROR: ${SECRET}`])).toThrow();
  });
});
