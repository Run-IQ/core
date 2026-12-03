import { describe, expect, it } from 'vitest';
import { EXCEPTION_MODEL } from '@run-iq/spec';
import { ExceptionProcessor } from '../../src/engine/ExceptionProcessor.js';
import { ModelRegistry } from '../../src/registry/ModelRegistry.js';
import { settle } from '../../src/engine/settlement.js';
import type { RuleException } from '@run-iq/spec';
import type { Rule } from '../../src/types/rule.js';
import { makeRule, StubModel } from '../helpers.js';

const registry = (): ModelRegistry => {
  const models = new ModelRegistry();
  models.register(new StubModel('m', 1));
  return models;
};

const carrier = (
  id: string,
  priority: number,
  exceptions: RuleException[],
  overrides: Partial<Rule> = {},
): Rule => makeRule({ id, model: EXCEPTION_MODEL, priority, exceptions, ...overrides });

describe('core#21 audit round 1 regressions', () => {
  it('does not fire a substitution carrier when settlement loses it on an excluded target', () => {
    const target = makeRule({ id: 'T', model: 'm' });
    const inhibitor = carrier('X', 1000, [{ kind: 'inhibit', targets: { ids: ['T'] } }]);
    const winner = carrier('A', 500, [
      { kind: 'substitute', targets: { ids: ['T'] }, params: { amount: 1 } },
    ]);
    const loser = carrier('B', 500, [
      { kind: 'substitute', targets: { ids: ['T'] }, params: { amount: 2 } },
    ]);

    const result = new ExceptionProcessor(registry()).apply(
      [target, inhibitor, winner, loser],
      'first',
    );

    expect(result.applied.filter((entry) => entry.ruleId === 'B')).toEqual([]);
    expect(result.skipped).toContainEqual(
      expect.objectContaining({ rule: loser, reason: 'RULE_CONFLICT' }),
    );
  });

  it('keeps short-circuit claims separate for local and pack-qualified outputs', () => {
    const local = carrier('local-carrier', 100, [{ kind: 'shortCircuit', output: 'x', value: 1 }]);
    const pack = carrier('pack-carrier', 100, [{ kind: 'shortCircuit', output: 'x', value: 2 }], {
      ruleSet: 'pack',
    });
    const localTarget = makeRule({ id: 'local-target', model: 'm', output: 'x' });
    const packTarget = makeRule({
      id: 'pack-target',
      model: 'm',
      ruleSet: 'pack',
      output: 'x',
    });

    const result = new ExceptionProcessor(registry()).apply(
      [local, pack, localTarget, packTarget],
      'throw',
    );

    expect([...result.shortCircuits.keys()]).toEqual(['x', 'pack:x']);
    expect(result.skipped.map((entry) => entry.rule.id)).toEqual(['local-target', 'pack-target']);
  });

  it('keys substitution records by the carrier rule, not only its label', () => {
    const localTarget = makeRule({ id: 'TL', model: 'm' });
    const packTarget = makeRule({ id: 'TP', model: 'm', ruleSet: 'pack' });
    const local = carrier('A', 100, [
      { kind: 'substitute', targets: { ids: ['TL'] }, params: { amount: 1 } },
    ]);
    const pack = carrier(
      'A',
      90,
      [{ kind: 'substitute', targets: { ids: ['TP'] }, params: { amount: 2 } }],
      { ruleSet: 'pack' },
    );

    const result = new ExceptionProcessor(registry()).apply(
      [localTarget, packTarget, local, pack],
      'throw',
    );

    expect(result.applied).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ruleId: 'A', affected: [{ ruleId: 'TL' }] }),
        expect.objectContaining({ ruleId: 'A', affected: [{ ruleId: 'TP' }] }),
      ]),
    );
    expect(result.rules.map((rule) => [rule.ruleSet ?? 'local', rule.id])).toEqual([
      ['local', 'TL'],
      ['pack', 'TP'],
    ]);
  });

  it('treats a scalar claim and a nested object claim at the same path as conflicting', () => {
    const scalar = carrier('a', 100, [
      { kind: 'substitute', targets: { ids: ['T'] }, params: { a: 1 } },
    ]);
    const nested = carrier('b', 100, [
      { kind: 'substitute', targets: { ids: ['T'] }, params: { a: { b: 2 } } },
    ]);
    const target = makeRule({ id: 'T', model: 'm' });

    const result = settle([
      { rule: scalar, c: 1 },
      { rule: nested, c: 1 },
      { rule: target, c: 1 },
    ]);

    expect(result.fire.get(scalar)).toBe(1);
    expect(result.fire.get(nested)).toBe(0);
    expect(result.states.get(nested)).toMatchObject({ state: 'out', reason: 'RULE_CONFLICT' });
  });

  it('marks a pending carrier as fired when its own params are refused', () => {
    const carrierRule = makeRule({
      id: 'C',
      model: 'm',
      priority: 100,
      exceptions: [{ kind: 'shortCircuit', output: 'value', value: 4 }],
    });
    const paramsFaults = new Map([
      [
        'C@1',
        {
          cause: 'INVALID_PARAMS' as const,
          detail: 'bad params',
          proofDetail: 'bad params',
        },
      ],
    ]);

    const result = new ExceptionProcessor(registry()).apply([carrierRule], 'throw', paramsFaults);

    expect(result.pending[0]).toMatchObject({ rule: carrierRule, fired: true });
    expect(result.pending[0]).not.toHaveProperty('shortCircuits');
    expect(result.shortCircuits.get('value')).toBeDefined();
  });
});
