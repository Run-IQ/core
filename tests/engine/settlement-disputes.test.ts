import { describe, expect, it } from 'vitest';
import { EXCEPTION_MODEL } from '@run-iq/spec';
import type { RuleException } from '@run-iq/spec';
import type { Rule } from '../../src/types/rule.js';
import { findStratificationCycle, settle } from '../../src/engine/settlement.js';
import { makeRule } from '../helpers.js';

const carrier = (id: string, priority: number, exceptions: unknown[], more: object = {}): Rule =>
  makeRule({
    id,
    model: EXCEPTION_MODEL,
    priority,
    exceptions: exceptions as RuleException[],
    ...more,
  });
const substitute = (value: number): object => ({
  kind: 'substitute',
  targets: { ids: ['T'] },
  params: { amount: value },
});
const inhibit = (...ids: string[]): object => ({ kind: 'inhibit', targets: { ids } });

const T = makeRule({ id: 'T', model: 'm', priority: 1 });
const X = makeRule({ id: 'X', model: 'm', priority: 1, output: 'x' });
const A = carrier('A', 10, [substitute(1)]);
const B = carrier('B', 10, [substitute(2), inhibit('X')]);

const statesOf = (
  given: readonly (readonly [Rule, 1 | undefined])[],
  failures: readonly Rule[] = [],
): Record<string, string> => {
  const { states } = settle(
    given.map(([rule, c]) => ({ rule, c })),
    new Set(failures),
  );
  return Object.fromEntries(
    [...states].map(([rule, state]) => [rule.id, [state.state, state.reason].join(' ').trim()]),
  );
};

describe('F1: a dispute counts while its target does', () => {
  it('the target is in force: the later carrier loses', () => {
    expect(
      statesOf([
        [T, 1],
        [A, 1],
        [B, 1],
        [X, 1],
      ]),
    ).toMatchObject({
      B: 'out RULE_CONFLICT',
      X: 'live',
    });
  });

  it('the target is not known: the later carrier and its targets wait', () => {
    expect(
      statesOf([
        [T, undefined],
        [A, 1],
        [B, 1],
        [X, 1],
      ]),
    ).toMatchObject({
      A: 'live',
      B: 'pending UNDETERMINED',
      X: 'pending PENDING_CARRIER',
    });
  });

  it('the target is not in play: no dispute', () => {
    expect(
      statesOf([
        [A, 1],
        [B, 1],
        [X, 1],
      ]),
    ).toMatchObject({ B: 'live', X: 'out INHIBITED' });
  });

  it('the computation of the target failed: the dispute is not certain', () => {
    expect(
      statesOf(
        [
          [T, 1],
          [A, 1],
          [B, 1],
          [X, 1],
        ],
        [T],
      ),
    ).toMatchObject({
      B: 'pending UNDETERMINED',
      X: 'pending PENDING_CARRIER',
    });
  });

  it('a higher carrier cancels the target: no dispute, and not known while it is not known', () => {
    const H = carrier('H', 20, [inhibit('T')]);
    expect(
      statesOf([
        [T, 1],
        [A, 1],
        [B, 1],
        [X, 1],
        [H, 1],
      ]),
    ).toMatchObject({
      B: 'live',
      X: 'out INHIBITED',
      T: 'out INHIBITED',
    });
    expect(
      statesOf([
        [T, 1],
        [A, 1],
        [B, 1],
        [X, 1],
        [H, undefined],
      ]),
    ).toMatchObject({
      B: 'pending UNDETERMINED',
      X: 'pending PENDING_CARRIER',
    });
  });

  it('a higher carrier that is itself cancelled cancels nothing', () => {
    const H = carrier('H', 20, [inhibit('T')]);
    const G = carrier('G', 30, [inhibit('H')]);
    expect(
      statesOf([
        [T, 1],
        [A, 1],
        [B, 1],
        [X, 1],
        [H, 1],
        [G, 1],
      ]),
    ).toMatchObject({
      H: 'out INHIBITED',
      B: 'out RULE_CONFLICT',
      X: 'live',
    });
  });

  it('a carrier of the same priority does not lift the dispute', () => {
    const E = carrier('0', 10, [inhibit('T')]);
    expect(
      statesOf([
        [T, 1],
        [A, 1],
        [B, 1],
        [X, 1],
        [E, 1],
      ]),
    ).toMatchObject({
      B: 'out RULE_CONFLICT',
    });
  });

  it('a short-circuit dispute always counts, next to a substitution one', () => {
    const left = carrier('A', 10, [substitute(1), { kind: 'shortCircuit', output: 'y', value: 1 }]);
    const right = carrier('B', 10, [
      substitute(2),
      { kind: 'shortCircuit', output: 'y', value: 2 },
    ]);
    expect(
      statesOf([
        [T, undefined],
        [left, 1],
        [right, 1],
      ]),
    ).toMatchObject({
      B: 'out RULE_CONFLICT',
    });
  });

  it('F5: a carrier that cancels a disputed target is read by the dispute', () => {
    // H waits for M (its group), M waits for B (which inhibits it), B waits for H
    const M = makeRule({ id: 'M', model: 'm', priority: 30, dominanceGroup: 'g' });
    const H = carrier('H', 20, [inhibit('T')], { dominanceGroup: 'g' });
    const last = carrier('B', 10, [substitute(2), inhibit('M')]);
    const ids = (rules: readonly Rule[]): string[] | undefined =>
      findStratificationCycle(rules)
        ?.map((rule) => (typeof rule === 'string' ? rule : rule.id))
        .map((label) => label.split('@')[0] as string)
        .sort();
    expect(ids([T, M, A, H, last])).toEqual(['B', 'H']);
    // without the dispute there is no loop
    expect(ids([T, M, H, last])).toBeUndefined();
  });
});
