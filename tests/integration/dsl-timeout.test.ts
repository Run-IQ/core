import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { PPEEngine } from '../../src/engine/PPEEngine.js';
import type { DSLEvaluator } from '../../src/types/dsl.js';
import { makeRule, makeInput, StubModel, StubPlugin } from '../helpers.js';

// The contract of a DSL evaluator is synchronous (`evaluate` returns a boolean): a promise is a
// breach, never awaited, and its rejection is handled. A DSL that is slow is the sandbox's matter
// (phase 3): the engine does not wait for it.
let rejections: unknown[] = [];
const onRejection = (reason: unknown): void => {
  rejections.push(reason);
};
beforeEach(() => {
  rejections = [];
  process.on('unhandledRejection', onRejection);
});
afterEach(() => {
  process.off('unhandledRejection', onRejection);
});

const promising: DSLEvaluator = {
  dsl: 'slow-dsl',
  version: '1.0.0',
  evaluate: (): boolean => {
    return new Promise((_resolve, reject) =>
      setTimeout(() => reject(new Error('late')), 20),
    ) as never;
  },
};

describe('a DSL that returns a promise', () => {
  it('is excluded as DSL_ERROR, naming the breach, and its rejection is handled', async () => {
    const engine = new PPEEngine({
      plugins: [new StubPlugin('test', [new StubModel('m', 500)])],
      dsls: [promising],
      strict: false,
      timeout: { dsl: 50, hook: 500 },
    });
    const rule = makeRule({
      id: 'r-slow',
      model: 'm',
      params: {},
      condition: { dsl: 'slow-dsl', value: { always: true } },
    });
    const result = await engine.evaluate([rule], makeInput());
    expect(result.skippedRules).toEqual([]);
    expect(result.pendingRules).toHaveLength(1);
    expect(result.pendingRules[0]?.reason).toBe('ERROR');
    expect(result.pendingRules[0]?.detail).toMatch(/^DSL_ERROR: .*returned a promise/);
    expect(result.pendingRules[0]?.proofDetail).toBe(
      'DSL_ERROR: condition of r-slow@1 returned a promise',
    );
    expect(result.value).toBeUndefined();
    expect(result.outputs['value']).toMatchObject({ status: 'undetermined', pending: ['r-slow'] });
    expect(result.outputs['value']).not.toHaveProperty('value');
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(rejections).toEqual([]); // the late rejection was handled
  });

  it('continues evaluating other rules', async () => {
    const engine = new PPEEngine({
      plugins: [new StubPlugin('test', [new StubModel('m', 200)])],
      dsls: [promising],
      strict: false,
      timeout: { dsl: 50, hook: 500 },
    });
    const slowRule = makeRule({
      id: 'r-slow',
      model: 'm',
      params: {},
      condition: { dsl: 'slow-dsl', value: {} },
    });
    const normalRule = makeRule({ id: 'r-normal', model: 'm', params: {} });
    const result = await engine.evaluate([slowRule, normalRule], makeInput());
    expect(result.skippedRules).toEqual([]);
    expect(result.pendingRules.map((p) => [p.rule.id, p.reason])).toEqual([['r-slow', 'ERROR']]);
    expect(result.appliedRules.map((rule) => rule.id)).toEqual(['r-normal']);
    // Both rules feed the same output: it is undetermined, with no value.
    expect(result.value).toBeUndefined();
    expect(result.outputs['value']).toMatchObject({ status: 'undetermined', pending: ['r-slow'] });
    expect(result.outputs['value']).not.toHaveProperty('value');
  });
});

describe('the measured timeout of a synchronous DSL (timeout.dsl)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['performance'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const clocked = (advance: number, outcome: 'return' | 'throw'): DSLEvaluator => ({
    dsl: 'clocked',
    version: '1.0.0',
    evaluate: (): boolean => {
      vi.advanceTimersByTime(advance);
      if (outcome === 'throw') throw new Error('boom');
      return true;
    },
  });
  const run = (dsl: DSLEvaluator) =>
    new PPEEngine({
      plugins: [new StubPlugin('test', [new StubModel('m', 7)])],
      dsls: [dsl],
      strict: false,
      timeout: { dsl: 10 },
    }).evaluate(
      [makeRule({ id: 'R1', model: 'm', params: {}, condition: { dsl: 'clocked', value: {} } })],
      makeInput(),
    );

  it('a call that returns after more than timeout.dsl ms is pending TIMEOUT', async () => {
    const result = await run(clocked(11, 'return'));
    expect(result.appliedRules).toEqual([]);
    expect(result.skippedRules).toEqual([]);
    expect(result.pendingRules).toHaveLength(1);
    expect(result.pendingRules[0]?.reason).toBe('ERROR');
    expect(result.pendingRules[0]?.detail).toBe('TIMEOUT: condition exceeded 10 ms');
    expect(result.pendingRules[0]?.proofDetail).toBe('TIMEOUT: condition of R1@1 exceeded 10 ms');
    expect(result.value).toBeUndefined();
    expect(result.outputs['value']).toMatchObject({ status: 'undetermined', pending: ['R1'] });
    expect(result.outputs['value']).not.toHaveProperty('value');
  });

  it('a call that takes exactly timeout.dsl ms is applied', async () => {
    const result = await run(clocked(10, 'return'));
    expect(result.pendingRules).toEqual([]);
    expect(result.appliedRules.map((rule) => rule.id)).toEqual(['R1']);
    expect(result.value).toBe(7);
  });

  it('a call that is slow and then throws is a DSL_ERROR, not a timeout', async () => {
    const result = await run(clocked(11, 'throw'));
    expect(result.pendingRules).toHaveLength(1);
    expect(result.pendingRules[0]?.reason).toBe('ERROR');
    expect(result.pendingRules[0]?.detail).toMatch(/^DSL_ERROR: /);
    expect(result.pendingRules[0]?.proofDetail).toBe('DSL_ERROR: condition of R1@1 threw');
  });
});
