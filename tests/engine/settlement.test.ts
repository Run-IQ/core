import { describe, expect, it } from 'vitest';
import { EXCEPTION_MODEL } from '@run-iq/spec';
import type { RuleException } from '@run-iq/spec';
import type { Rule } from '../../src/types/rule.js';
import {
  findStratificationCycle,
  matchesRuleSelector,
  settle,
  staticCycle,
  type SettlementMetrics,
} from '../../src/engine/settlement.js';
import { makeRule } from '../helpers.js';
import {
  settle as referenceSettle,
  staticCycle as referenceStaticCycle,
  type ReferenceRule,
} from './settlementReference.js';
import { runSelectorOracle } from './selectorOracle.js';

const inhibit = (ids: string[]) => ({ kind: 'inhibit' as const, targets: { ids } });
describe('settlement', () => {
  it('settles a rule with its condition and exposes the F1 values', () => {
    const rule = makeRule({ id: 'R', model: 'm' });
    const result = settle([{ rule, c: 1 }]);

    expect(result.states.get(rule)).toEqual({ state: 'live' });
    expect(result.force.get(rule)).toBeUndefined();
    expect(result.fire.get(rule)).toBeUndefined();
    expect(result.effect.get(rule)).toBeUndefined();
  });

  it('detects a cycle in dependencies between real selectors', () => {
    const b = makeRule({
      id: 'B',
      model: EXCEPTION_MODEL,
      priority: 100,
      dominanceGroup: 'g',
      exceptions: [inhibit(['A'])],
    });
    const dominant = makeRule({ id: 'A', model: 'm', priority: 200, dominanceGroup: 'g' });

    expect(staticCycle([dominant, b])).toBe(true);
  });

  it('detects a two-carrier dependency loop', () => {
    const a = makeRule({
      id: 'A',
      model: EXCEPTION_MODEL,
      priority: 100,
      dominanceGroup: 'g',
      exceptions: [inhibit(['B', 'Z'])],
    });
    const b = makeRule({
      id: 'B',
      model: EXCEPTION_MODEL,
      priority: 100,
      dominanceGroup: 'g',
      exceptions: [inhibit(['A'])],
    });
    expect(staticCycle([b, a])).toBe(true);
  });

  it('does not read a later inhibitor of a carrier group member', () => {
    const k = makeRule({
      id: 'K',
      model: EXCEPTION_MODEL,
      priority: 6,
      dominanceGroup: 'g',
      exceptions: [{ kind: 'shortCircuit', output: 'k', value: 1 }],
    });
    const d = makeRule({
      id: 'D',
      model: EXCEPTION_MODEL,
      priority: 5,
      dominanceGroup: 'g',
      exceptions: [{ kind: 'shortCircuit', output: 'd', value: 1 }],
    });
    const z = makeRule({
      id: 'Z',
      model: EXCEPTION_MODEL,
      priority: 1,
      exceptions: [inhibit(['K', 'D'])],
    });

    expect(staticCycle([k, d, z])).toBe(false);
  });

  it('does not let a carrier selector select itself', () => {
    const carrier = makeRule({
      id: 'carrier',
      model: EXCEPTION_MODEL,
      dominanceGroup: 'g',
      tags: ['marked'],
      exceptions: [{ kind: 'inhibit', targets: { tags: ['marked'] } }],
    });

    expect(staticCycle([carrier])).toBe(false);
    expect(settle([{ rule: carrier, c: 1 }]).states.get(carrier)).toEqual({ state: 'live' });
  });

  it.each(['inhibit', 'substitute'] as const)(
    'does not let a non-exception carrier select itself through a %s selector',
    (kind) => {
      const dominant = makeRule({
        id: 'dominant',
        model: 'm',
        priority: 200,
        dominanceGroup: 'g',
      });
      const carrier = makeRule({
        id: 'carrier',
        model: 'm',
        priority: 100,
        dominanceGroup: 'g',
        tags: ['marked'],
        exceptions:
          kind === 'inhibit'
            ? [{ kind: 'inhibit', targets: { tags: ['marked'] } }]
            : [{ kind: 'substitute', targets: { tags: ['marked'] }, params: { rate: 1 } }],
      });

      expect(staticCycle([dominant, carrier])).toBe(false);
      expect(
        settle([
          { rule: dominant, c: undefined },
          { rule: carrier, c: 1 },
        ]).states.get(carrier),
      ).toMatchObject({ state: 'pending', reason: 'PENDING_DOMINANT', winner: dominant });
    },
  );

  it('does not select an exception rule through an outputs selector', () => {
    const carrier = makeRule({
      id: 'carrier',
      model: EXCEPTION_MODEL,
      exceptions: [{ kind: 'inhibit', targets: { outputs: ['value'] } }],
    });
    const target = makeRule({
      id: 'target',
      model: EXCEPTION_MODEL,
      output: 'value',
      exceptions: [{ kind: 'shortCircuit', output: 'other', value: 1 }],
    });

    expect(matchesRuleSelector(target, { outputs: ['value'] }, carrier)).toBe(false);
    expect(staticCycle([carrier, target])).toBe(false);
  });

  it('resolves bare selectors in the carrier rule set', () => {
    const carrier = makeRule({
      id: 'carrier',
      model: EXCEPTION_MODEL,
      ruleSet: 'p',
      exceptions: [{ kind: 'inhibit', targets: { ids: ['a'] } }],
    });
    const packTarget = makeRule({ id: 'a', model: 'm', ruleSet: 'p' });
    const localTarget = makeRule({ id: 'a', model: 'm' });

    const result = settle([
      { rule: carrier, c: 1 },
      { rule: packTarget, c: 1 },
      { rule: localTarget, c: 1 },
    ]);
    expect(result.states.get(packTarget)).toEqual({
      state: 'out',
      reason: 'INHIBITED',
      winner: carrier,
    });
    expect(result.states.get(localTarget)).toEqual({ state: 'live' });
  });

  it('keeps a qualified output target in the selector index', () => {
    const carrier = makeRule({
      id: 'carrier',
      model: EXCEPTION_MODEL,
      ruleSet: 'p',
      exceptions: [{ kind: 'inhibit', targets: { outputs: ['x'] } }],
    });
    const target = makeRule({ id: 'target', model: 'm', ruleSet: 'p', output: 'p:x' });

    expect(matchesRuleSelector(target, { outputs: ['x'] }, carrier)).toBe(true);
    expect(
      settle([
        { rule: carrier, c: 1 },
        { rule: target, c: 1 },
      ]).states.get(target),
    ).toEqual({
      state: 'out',
      reason: 'INHIBITED',
      winner: carrier,
    });
  });

  it('matches qualified output selectors in the carrier rule set', () => {
    const carrier = makeRule({
      id: 'carrier',
      model: EXCEPTION_MODEL,
      ruleSet: 'p',
      exceptions: [{ kind: 'inhibit', targets: { outputs: ['x'] } }],
    });
    const target = makeRule({ id: 'target', model: 'm', ruleSet: 'p', output: 'x' });

    expect(
      settle([
        { rule: carrier, c: 1 },
        { rule: target, c: 1 },
      ]).states.get(target),
    ).toEqual({
      state: 'out',
      reason: 'INHIBITED',
      winner: carrier,
    });
  });

  it('matches rule-set selectors without collapsing pack rules into local', () => {
    const carrier = makeRule({
      id: 'carrier',
      model: EXCEPTION_MODEL,
      exceptions: [{ kind: 'inhibit', targets: { tags: ['t'], ruleSets: ['p'] } }],
    });
    const target = makeRule({ id: 'target', model: 'm', ruleSet: 'p', tags: ['t'] });

    expect(
      settle([
        { rule: carrier, c: 1 },
        { rule: target, c: 1 },
      ]).states.get(target),
    ).toEqual({
      state: 'out',
      reason: 'INHIBITED',
      winner: carrier,
    });
  });

  it('matches the selector index with a full scan on 4,000 seeded rule sets', () => {
    let seed = 0x9e3779b9;
    const next = (limit: number): number => {
      seed = Math.imul(seed, 1664525) + 1013904223;
      return (seed >>> 0) % limit;
    };
    const selectors = [
      (index: number) => ({ ids: [index % 2 === 0 ? 'target-0' : 'p:target-1'] }),
      (index: number) => ({ outputs: [index % 2 === 0 ? 'x' : 'p:y'] }),
      (index: number) => ({ tags: [index % 2 === 0 ? 'blue' : 'red'] }),
      (index: number) => ({ models: [index % 2 === 0 ? 'm' : 'n'] }),
      () => ({ dimensions: { region: 'eu' } }),
    ] as const;

    for (let index = 0; index < 4_000; index += 1) {
      const carrier = makeRule({
        id: `carrier-${index}`,
        model: EXCEPTION_MODEL,
        ruleSet: 'p',
        exceptions: [{ kind: 'inhibit', targets: selectors[next(selectors.length)]!(index) }],
      });
      const targets = Array.from({ length: 6 }, (_, targetIndex) => {
        const ruleSet = targetIndex % 3 === 0 ? 'p' : 'q';
        return makeRule({
          id: `target-${targetIndex}`,
          model: targetIndex % 2 === 0 ? 'm' : 'n',
          ruleSet,
          output: targetIndex % 2 === 0 ? (targetIndex % 3 === 0 ? 'p:x' : 'x') : 'p:y',
          tags: [targetIndex % 2 === 0 ? 'blue' : 'red'],
          dimensions: { region: targetIndex % 2 === 0 ? 'eu' : 'us' },
        });
      });
      const selector = carrier.exceptions![0]!;
      if (selector.kind !== 'inhibit') throw new Error('test setup');
      const expected = targets
        .filter((target) => matchesRuleSelector(target, selector.targets, carrier))
        .map((target) => target.id)
        .sort();
      const actual = targets
        .filter(
          (target) =>
            settle([
              { rule: carrier, c: 1 },
              { rule: target, c: 1 },
            ]).states.get(target)?.reason === 'INHIBITED',
        )
        .map((target) => target.id)
        .sort();
      expect(actual).toEqual(expected);
    }
  }, 20_000);

  it('accepts a same-priority rival when only the preceding rival is read', () => {
    const a = makeRule({
      id: 'A',
      model: EXCEPTION_MODEL,
      priority: 100,
      exceptions: [{ kind: 'shortCircuit', output: 'value', value: 1 }],
    });
    const b = makeRule({
      id: 'B',
      model: EXCEPTION_MODEL,
      priority: 100,
      exceptions: [{ kind: 'shortCircuit', output: 'value', value: 2 }],
    });

    expect(staticCycle([a, b])).toBe(false);
  });

  it('returns only strongly connected carriers, not a carrier that depends on the loop', () => {
    const a = makeRule({
      id: 'A',
      model: EXCEPTION_MODEL,
      priority: 100,
      dominanceGroup: 'g',
      exceptions: [inhibit(['B'])],
    });
    const b = makeRule({
      id: 'B',
      model: EXCEPTION_MODEL,
      priority: 100,
      dominanceGroup: 'g',
      exceptions: [inhibit(['A'])],
    });
    const dependent = makeRule({
      id: 'Z',
      model: EXCEPTION_MODEL,
      priority: 50,
      exceptions: [{ kind: 'shortCircuit', output: 'other', value: 1 }],
    });

    expect(findStratificationCycle([dependent, b, a])?.map((rule) => rule.id)).toEqual(['A', 'B']);
  });

  it('does not hold an exception rule behind an unknown substitution', () => {
    const carrier = makeRule({
      id: 'C',
      model: EXCEPTION_MODEL,
      exceptions: [{ kind: 'substitute', targets: { ids: ['T'] }, params: { value: 2 } }],
    });
    const target = makeRule({
      id: 'T',
      model: EXCEPTION_MODEL,
      exceptions: [{ kind: 'shortCircuit', output: 'value', value: 1 }],
    });

    const result = settle([
      { rule: carrier, c: undefined },
      { rule: target, c: 1 },
    ]);

    expect(result.states.get(target)).toEqual({ state: 'live' });
  });

  it('reports an unresolved carrier conflict after the condition is known', () => {
    const pending = makeRule({
      id: 'A',
      model: EXCEPTION_MODEL,
      priority: 100,
      exceptions: [{ kind: 'shortCircuit', output: 'value', value: 1 }],
    });
    const known = makeRule({
      id: 'B',
      model: EXCEPTION_MODEL,
      priority: 100,
      exceptions: [{ kind: 'shortCircuit', output: 'value', value: 2 }],
    });

    const result = settle([
      { rule: known, c: 1 },
      { rule: pending, c: undefined },
    ]);

    expect(result.states.get(known)).toEqual({ state: 'pending', reason: 'UNDETERMINED' });
  });

  it('computes a carrier only after force and conflict are both known', () => {
    const carrier = makeRule({
      id: 'C',
      model: EXCEPTION_MODEL,
      exceptions: [{ kind: 'inhibit', targets: { ids: ['T'] } }],
    });
    const target = makeRule({ id: 'T', model: 'm' });

    const result = settle([
      { rule: target, c: 1 },
      { rule: carrier, c: 1 },
    ]);

    expect(result.states.get(carrier)).toEqual({ state: 'live' });
    expect(result.force.get(carrier)).toBe(1);
    expect(result.conflict.get(carrier)).toBe(0);
    expect(result.fire.get(carrier)).toBe(1);
  });

  it('applies the F2 lines in order', () => {
    const inhibitor = makeRule({
      id: 'I',
      model: EXCEPTION_MODEL,
      priority: 200,
      exceptions: [inhibit(['blocked'])],
    });
    const blocked = makeRule({ id: 'blocked', model: 'm', priority: 100 });
    const dominant = makeRule({ id: 'D', model: 'm', priority: 300, dominanceGroup: 'g' });
    const dominated = makeRule({ id: 'd', model: 'm', priority: 100, dominanceGroup: 'g' });
    const unknown = makeRule({ id: 'U', model: 'm' });
    const result = settle([
      { rule: inhibitor, c: 1 },
      { rule: blocked, c: 1 },
      { rule: dominant, c: 1 },
      { rule: dominated, c: 1 },
      { rule: unknown, c: undefined },
    ]);

    expect(result.states.get(blocked)).toMatchObject({ state: 'out', reason: 'INHIBITED' });
    expect(result.states.get(dominated)).toMatchObject({
      state: 'out',
      reason: 'DOMINATED',
      winner: dominant,
    });
    expect(result.states.get(unknown)).toEqual({ state: 'pending', reason: 'UNDETERMINED' });
  });

  it('holds targets of a pending carrier and reports its own force separately', () => {
    const carrierRule = makeRule({
      id: 'C',
      model: EXCEPTION_MODEL,
      exceptions: [inhibit(['T'])],
    });
    const target = makeRule({ id: 'T', model: 'm' });
    const result = settle([
      { rule: target, c: 1 },
      { rule: carrierRule, c: undefined },
    ]);

    expect(result.states.get(carrierRule)).toEqual({
      state: 'pending',
      reason: 'UNDETERMINED',
    });
    expect(result.states.get(target)).toMatchObject({
      state: 'pending',
      reason: 'PENDING_CARRIER',
      holder: carrierRule,
    });
    expect(result.force.get(carrierRule)).toBeUndefined();
    expect(result.effect.get(carrierRule)).toBeUndefined();
  });

  it('holds a lower rule behind an unknown dominant', () => {
    const high = makeRule({ id: 'high', model: 'm', priority: 200, dominanceGroup: 'g' });
    const low = makeRule({ id: 'low', model: 'm', priority: 100, dominanceGroup: 'g' });
    const result = settle([
      { rule: low, c: 1 },
      { rule: high, c: undefined },
    ]);

    expect(result.states.get(low)).toMatchObject({
      state: 'pending',
      reason: 'PENDING_DOMINANT',
      winner: high,
    });
  });

  it('reports a certain same-priority carrier conflict', () => {
    const a = makeRule({
      id: 'a',
      model: EXCEPTION_MODEL,
      priority: 100,
      exceptions: [{ kind: 'shortCircuit', output: 'value', value: 1 }],
    });
    const b = makeRule({
      id: 'b',
      model: EXCEPTION_MODEL,
      priority: 100,
      exceptions: [{ kind: 'shortCircuit', output: 'value', value: 2 }],
    });
    const result = settle([
      { rule: b, c: 1 },
      { rule: a, c: 1 },
    ]);

    expect(result.states.get(a)?.state).toBe('live');
    expect(result.states.get(b)).toEqual({ state: 'out', reason: 'RULE_CONFLICT' });
    expect(result.fire.get(a)).toBe(1);
    expect(result.fire.get(b)).toBe(0);
  });

  it('treats a carrier with two values for one substitution key as a rival', () => {
    const a = makeRule({
      id: 'a',
      model: EXCEPTION_MODEL,
      priority: 100,
      exceptions: [
        { kind: 'substitute', targets: { ids: ['target'] }, params: { rate: 1 } },
        { kind: 'substitute', targets: { ids: ['target'] }, params: { rate: 2 } },
      ],
    });
    const b = makeRule({
      id: 'b',
      model: EXCEPTION_MODEL,
      priority: 100,
      exceptions: [{ kind: 'substitute', targets: { ids: ['target'] }, params: { rate: 1 } }],
    });
    const target = makeRule({ id: 'target', model: 'm' });
    const result = settle([
      { rule: b, c: 1 },
      { rule: a, c: 1 },
      { rule: target, c: 1 },
    ]);

    expect(result.fire.get(a)).toBe(1);
    expect(result.fire.get(b)).toBe(0);
    expect(result.states.get(b)).toEqual({ state: 'out', reason: 'RULE_CONFLICT' });
  });

  it('qualifies short-circuit outputs by the carrier rule set', () => {
    const local = makeRule({
      id: 'local',
      model: EXCEPTION_MODEL,
      priority: 100,
      exceptions: [{ kind: 'shortCircuit', output: 'x', value: 1 }],
    });
    const pack = makeRule({
      id: 'pack',
      model: EXCEPTION_MODEL,
      ruleSet: 'p',
      priority: 100,
      exceptions: [{ kind: 'shortCircuit', output: 'x', value: 2 }],
    });
    const separate = settle([
      { rule: local, c: 1 },
      { rule: pack, c: 1 },
    ]);
    expect(separate.fire.get(local)).toBe(1);
    expect(separate.fire.get(pack)).toBe(1);

    const qualifiedLocal = makeRule({
      id: 'local',
      model: EXCEPTION_MODEL,
      ruleSet: 'p',
      priority: 100,
      exceptions: [{ kind: 'shortCircuit', output: 'x', value: 1 }],
    });
    const qualified = makeRule({
      id: 'qualified',
      model: EXCEPTION_MODEL,
      ruleSet: 'p',
      priority: 100,
      exceptions: [{ kind: 'shortCircuit', output: 'p:x', value: 2 }],
    });
    const same = settle([
      { rule: qualifiedLocal, c: 1 },
      { rule: qualified, c: 1 },
    ]);
    expect(same.fire.get(qualifiedLocal)).toBe(1);
    expect(same.fire.get(qualified)).toBe(0);
    expect(same.states.get(qualified)).toEqual({ state: 'out', reason: 'RULE_CONFLICT' });
  });

  it('takes two carriers of one label, in two rule sets, with several values each, for rivals', () => {
    const target = makeRule({ id: 'T', model: 'm', tags: ['t'] });
    const several = (ruleSet: string, rate: number): Rule => ({
      ...makeRule({
        id: 'A',
        model: EXCEPTION_MODEL,
        priority: 5,
        exceptions: [1, rate].map((value) => ({
          kind: 'substitute' as const,
          targets: { tags: ['t'], ruleSets: ['local'] },
          params: { rate: value },
        })),
      }),
      ruleSet,
    });
    const p = several('p', 2);
    const q = several('q', 3);
    const result = settle([p, q, target].map((rule) => ({ rule, c: 1 as const })));

    expect([result.conflict.get(p), result.conflict.get(q)]).toEqual([0, 1]);
    expect([result.fire.get(p), result.fire.get(q)]).toEqual([1, 0]);
  });

  it('finds the rivals of one substitution key as a comparison of every pair does, on 2,000 sets', () => {
    let seed = 11;
    const rnd = (limit: number): number => {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
      return (seed >>> 8) % limit;
    };
    const target = makeRule({ id: 'T', model: 'm' });
    let conflicts = 0;
    let several = 0;
    for (let set = 0; set < 2_000; set += 1) {
      const claims = new Map<Rule, Set<number>>();
      const carriers = Array.from({ length: 2 + rnd(11) }, (_, index) => {
        const values = new Set(Array.from({ length: rnd(4) === 0 ? 2 : 1 }, () => rnd(4)));
        const carrier = makeRule({
          id: `k${String(index).padStart(2, '0')}`,
          model: EXCEPTION_MODEL,
          priority: 5,
          exceptions: [...values].map((value) => ({
            kind: 'substitute' as const,
            targets: { ids: ['T'] },
            params: { rate: value },
          })),
        });
        if (values.size > 1) several += 1;
        claims.set(carrier, values);
        return carrier;
      });
      const differ = (a: Rule, b: Rule): boolean =>
        [...(claims.get(a) as Set<number>)].some((left) =>
          [...(claims.get(b) as Set<number>)].some((right) => left !== right),
        );
      const conditions = new Map(
        carriers.map((rule) => [rule, ([1, 1, 0, undefined] as const)[rnd(4)]]),
      );
      const result = settle([
        { rule: target, c: 1 as const },
        ...carriers.map((rule) => ({ rule, c: conditions.get(rule) })),
      ]);
      // same priority, processed in id order: conflict is the "or" of the earlier rivals that fire
      const fires = new Map<Rule, 0 | 1 | undefined>();
      for (const carrier of carriers) {
        const earlier = [...fires].filter(([other]) => differ(other, carrier)).map(([, f]) => f);
        const conflict = earlier.includes(1) ? 1 : earlier.includes(undefined) ? undefined : 0;
        const c = conditions.get(carrier);
        fires.set(
          carrier,
          c === 0 || conflict === 1 ? 0 : c === 1 && conflict === 0 ? 1 : undefined,
        );
        if (conflict === 1) conflicts += 1;
        expect(result.conflict.get(carrier)).toBe(conflict);
        expect(result.fire.get(carrier)).toBe(fires.get(carrier));
      }
    }
    expect(conflicts).toBeGreaterThan(1_000);
    expect(several).toBeGreaterThan(1_000);
  });

  it('keeps the rivals of one substitution key not known while the earlier ones are not', () => {
    const target = makeRule({ id: 'T', model: 'm' });
    for (let count = 2; count <= 9; count += 1) {
      const carriers = Array.from({ length: count }, (_, index) =>
        makeRule({
          id: `k${index}`,
          model: EXCEPTION_MODEL,
          priority: 5,
          exceptions: [{ kind: 'substitute', targets: { ids: ['T'] }, params: { rate: index } }],
        }),
      );
      for (let unknown = 0; unknown < count - 1; unknown += 1) {
        const last = carriers[count - 1] as Rule;
        const inputs = [carriers[unknown] as Rule, last, target].map((rule, place) => ({
          rule,
          c: place === 0 ? undefined : (1 as const),
        }));
        const others = carriers
          .filter((rule, index) => index !== unknown && rule !== last)
          .map((rule) => ({ rule, c: 0 as const }));
        expect(settle([...inputs, ...others]).conflict.get(last)).toBeUndefined();
      }
    }
  });

  it('reads a loop through rivals on a plain rule outside every group', () => {
    const plain = makeRule({ id: 'T', model: 'm' });
    const member = makeRule({ id: 'M', model: 'm', priority: 9, dominanceGroup: 'g' });
    const substitute = (rate: number): RuleException => ({
      kind: 'substitute',
      targets: { ids: ['T'] },
      params: { rate },
    });
    const a = makeRule({
      id: 'A',
      model: EXCEPTION_MODEL,
      priority: 5,
      dominanceGroup: 'g',
      exceptions: [substitute(1)],
    });
    const b = makeRule({
      id: 'B',
      model: EXCEPTION_MODEL,
      priority: 5,
      exceptions: [substitute(2), inhibit(['M'])],
    });

    expect(findStratificationCycle([plain, member, a, b])).toEqual([a, b]);
    expect(findStratificationCycle([member, a, b])).toBeUndefined();
  });

  it('does no work on loops when no rule is a carrier', () => {
    const metrics: SettlementMetrics = { steps: 0 };
    const rules = Array.from({ length: 1_000 }, (_, index) =>
      makeRule({ id: `r${index}`, model: 'm', priority: index, dominanceGroup: 'g' }),
    );

    expect(findStratificationCycle(rules, metrics)).toBeUndefined();
    expect(metrics.steps).toBe(0);
  });

  it('builds no node for the plain rules outside the groups that hold a carrier', () => {
    const carrier = makeRule({
      id: 'K',
      model: EXCEPTION_MODEL,
      dominanceGroup: 'g',
      exceptions: [{ kind: 'shortCircuit', output: 'o', value: 1 }],
    });
    const stepsWith = (plain: number): number => {
      const metrics: SettlementMetrics = { steps: 0 };
      const rules = Array.from({ length: plain }, (_, index) =>
        makeRule({ id: `r${index}`, model: 'm', priority: index, dominanceGroup: 'h' }),
      );
      findStratificationCycle([carrier, ...rules], metrics);
      return metrics.steps;
    };

    expect(stepsWith(1_000)).toBe(stepsWith(0));
  });

  it('does no F5 work for carriers and plain rules with inherited groups', () => {
    const inheritedGroup = { dominanceGroup: 'inherited' };
    const inherited = (id: string, exceptions?: RuleException[]): Rule => {
      const own = makeRule({
        id,
        model: exceptions === undefined ? 'm' : EXCEPTION_MODEL,
        ...(exceptions === undefined ? {} : { exceptions }),
      });
      const rest = Object.fromEntries(
        Object.entries(own).filter(([key]) => key !== 'dominanceGroup'),
      );
      return Object.assign(Object.create(inheritedGroup) as object, rest) as unknown as Rule;
    };
    const carrier = inherited('carrier', [{ kind: 'shortCircuit', output: 'out', value: 1 }]);
    const stepsWith = (plain: number): number => {
      const metrics: SettlementMetrics = { steps: 0 };
      const rules = [
        carrier,
        ...Array.from({ length: plain }, (_, index) => inherited(`plain-${index}`)),
      ];
      expect(findStratificationCycle(rules, metrics)).toBeUndefined();
      return metrics.steps;
    };

    expect(stepsWith(2_000)).toBe(stepsWith(0));
  });

  it('assigns beaten nodes only to members held by their group', () => {
    const member = makeRule({ id: 'member', model: 'm', dominanceGroup: 'g', priority: 100 });
    const inherited = Object.assign(
      Object.create({ dominanceGroup: 'g' }) as object,
      makeRule({ id: 'inherited', model: 'm', priority: 1 }),
    ) as unknown as Rule;

    expect(
      settle([
        { rule: member, c: 1 },
        { rule: inherited, c: 1 },
      ]).states.get(inherited),
    ).toEqual({ state: 'live' });
  });

  it('reads a loop through a plain member of the group of a carrier', () => {
    const dominant = makeRule({ id: 'A', model: 'm', priority: 9, dominanceGroup: 'g' });
    const carrier = makeRule({
      id: 'B',
      model: EXCEPTION_MODEL,
      priority: 1,
      dominanceGroup: 'g',
      exceptions: [inhibit(['A'])],
    });

    expect(findStratificationCycle([carrier, dominant])).toEqual([carrier]);
  });

  it('reads an own dominance group only', () => {
    const inherited = (id: string): Rule => {
      const own = makeRule({ id, model: 'm', priority: 1 }) as unknown as Record<string, unknown>;
      const rest = Object.fromEntries(
        Object.entries(own).filter(([key]) => key !== 'dominanceGroup'),
      );
      return Object.assign(
        Object.create({ dominanceGroup: 'g' }) as object,
        rest,
      ) as unknown as Rule;
    };
    const a = inherited('A');
    const b = inherited('B');
    const result = settle([a, b].map((rule) => ({ rule, c: 1 as const })));

    expect([result.states.get(a), result.states.get(b)]).toEqual([
      { state: 'live' },
      { state: 'live' },
    ]);
  });

  it('keeps substitutions with different keys out of the rival relation', () => {
    const a = makeRule({
      id: 'a',
      model: EXCEPTION_MODEL,
      priority: 100,
      exceptions: [{ kind: 'substitute', targets: { ids: ['target'] }, params: { left: 1 } }],
    });
    const b = makeRule({
      id: 'b',
      model: EXCEPTION_MODEL,
      priority: 100,
      exceptions: [{ kind: 'substitute', targets: { ids: ['target'] }, params: { right: 2 } }],
    });
    const target = makeRule({ id: 'target', model: 'm' });
    const result = settle([
      { rule: a, c: 1 },
      { rule: b, c: 1 },
      { rule: target, c: 1 },
    ]);

    expect(result.fire.get(a)).toBe(1);
    expect(result.fire.get(b)).toBe(1);
  });

  it('keeps a failed dominant unknown to the rule below it', () => {
    const high = makeRule({ id: 'high', model: 'm', priority: 200, dominanceGroup: 'g' });
    const low = makeRule({ id: 'low', model: 'm', priority: 100, dominanceGroup: 'g' });
    const result = settle(
      [
        { rule: high, c: 1 },
        { rule: low, c: 1 },
      ],
      new Set([high]),
    );

    expect(result.states.get(low)).toMatchObject({
      state: 'pending',
      reason: 'PENDING_DOMINANT',
      winner: high,
    });
  });

  it('names the other unknown member as the pending dominant winner', () => {
    const first = makeRule({ id: 'a', model: 'm', priority: 100, dominanceGroup: 'g' });
    const second = makeRule({ id: 'b', model: 'm', priority: 100, dominanceGroup: 'g' });
    const result = settle(
      [
        { rule: second, c: 1 },
        { rule: first, c: 1 },
      ],
      new Set([first, second]),
    );

    expect(result.states.get(first)).toEqual({
      state: 'pending',
      reason: 'PENDING_DOMINANT',
      winner: second,
    });
    expect(result.states.get(second)).toEqual({
      state: 'pending',
      reason: 'PENDING_DOMINANT',
      winner: first,
    });
  });

  it('counts indexed substitution-rival work near n log n', () => {
    const build = (size: number): Rule[] => [
      makeRule({ id: 'target', model: 'm', priority: 1 }),
      ...Array.from({ length: size }, (_, index) =>
        makeRule({
          id: `carrier-${index}`,
          model: EXCEPTION_MODEL,
          priority: 100,
          exceptions: [
            {
              kind: 'substitute',
              targets: { ids: ['target'] },
              params: { rate: index },
            },
          ],
        }),
      ),
    ];
    const work = (size: number): number => {
      const metrics: SettlementMetrics = { steps: 0 };
      expect(findStratificationCycle(build(size), metrics)).toBeUndefined();
      return metrics.steps;
    };

    const start = performance.now();
    const fourHundred = work(400);
    const eightHundred = work(800);
    const sixteenHundred = work(1_600);
    expect(eightHundred).toBeLessThanOrEqual(fourHundred * 2.5);
    expect(sixteenHundred).toBeLessThanOrEqual(eightHundred * 2.5);
    expect(sixteenHundred).toBeGreaterThan(50_000);
    expect(performance.now() - start).toBeLessThan(5_000);
  }, 20_000);

  it('does not mark a fired carrier inhibited by a later carrier', () => {
    const fired = makeRule({
      id: 'fired',
      model: EXCEPTION_MODEL,
      priority: 200,
      exceptions: [{ kind: 'shortCircuit', output: 'a', value: 1 }],
    });
    const later = makeRule({
      id: 'later',
      model: EXCEPTION_MODEL,
      priority: 100,
      exceptions: [inhibit(['fired'])],
    });
    const result = settle([
      { rule: fired, c: 1 },
      { rule: later, c: 1 },
    ]);

    expect(result.fire.get(fired)).toBe(1);
    expect(result.states.get(fired)).not.toMatchObject({ reason: 'INHIBITED' });
  });

  it('does not hold a target after its carrier has fired', () => {
    const carrier = makeRule({
      id: 'carrier',
      model: EXCEPTION_MODEL,
      exceptions: [inhibit(['target'])],
    });
    const target = makeRule({ id: 'target', model: 'm' });
    const result = settle([
      { rule: carrier, c: 1 },
      { rule: target, c: 1 },
    ]);

    expect(result.fire.get(carrier)).toBe(1);
    expect(result.states.get(target)).toEqual({
      state: 'out',
      reason: 'INHIBITED',
      winner: carrier,
    });
  });

  it('keeps F5 and settlement work near linear across the audited shapes', () => {
    const metricsFor = (rules: readonly Rule[]): number => {
      const metrics: SettlementMetrics = { steps: 0 };
      expect(findStratificationCycle(rules, metrics)).toBeUndefined();
      settle(
        rules.map((rule) => ({ rule, c: 1 })),
        new Set(),
        metrics,
      );
      return metrics.steps;
    };
    const shapes = {
      unrelatedCarriers: (size: number): Rule[] =>
        Array.from({ length: size }, (_, index) =>
          makeRule({
            id: `unrelated-${index}`,
            model: EXCEPTION_MODEL,
            priority: size - index,
            exceptions: [{ kind: 'shortCircuit', output: `out-${index}`, value: index }],
          }),
        ),
      substitutionsOneKey: (size: number): Rule[] =>
        Array.from({ length: size }, (_, index) => [
          makeRule({ id: `sub-target-${index}`, model: 'm', priority: size - index }),
          makeRule({
            id: `sub-carrier-${index}`,
            model: EXCEPTION_MODEL,
            priority: size * 2 - index,
            exceptions: [
              {
                kind: 'substitute',
                targets: { ids: [`sub-target-${index}`] },
                params: { value: index },
              },
            ],
          }),
        ]).flat(),
      shortCircuitsOneOutput: (size: number): Rule[] =>
        Array.from({ length: size }, (_, index) =>
          makeRule({
            id: `short-${index}`,
            model: EXCEPTION_MODEL,
            priority: 100,
            exceptions: [{ kind: 'shortCircuit', output: 'one-output', value: index }],
          }),
        ),
      onePlainGroup: (size: number): Rule[] =>
        Array.from({ length: size }, (_, index) =>
          makeRule({
            id: `plain-${index}`,
            model: 'm',
            priority: size - index,
            dominanceGroup: 'g',
          }),
        ),
      groupCarriersWithInhibitors: (size: number): Rule[] => [
        ...Array.from({ length: size }, (_, index) =>
          makeRule({
            id: `group-carrier-${index}`,
            model: EXCEPTION_MODEL,
            priority: size - index + 100,
            dominanceGroup: 'g',
            exceptions: [{ kind: 'shortCircuit', output: `group-${index}`, value: index }],
          }),
        ),
        ...Array.from({ length: 50 }, (_, index) =>
          makeRule({
            id: `inhibitor-${index}`,
            model: EXCEPTION_MODEL,
            priority: 1,
            exceptions: [inhibit([`group-carrier-${index % size}`])],
          }),
        ),
      ],
    } as const;

    for (const build of Object.values(shapes)) {
      const small = metricsFor(build(80));
      const large = metricsFor(build(160));
      expect(large).toBeLessThanOrEqual(small * 2.5);
    }
  }, 20_000);

  it('selects the smaller indexed bucket whatever the selector field order', () => {
    const targets = Array.from({ length: 2_000 }, (_, index) =>
      makeRule({
        id: index === 0 ? 'target' : `target-${index}`,
        model: 'm',
        tags: ['shared'],
      }),
    );
    const stepsFor = (targetsSelector: { ids: string[]; tags: string[] }): number => {
      const carrier = makeRule({
        id: 'carrier',
        model: EXCEPTION_MODEL,
        exceptions: [{ kind: 'inhibit', targets: targetsSelector }],
      });
      const metrics: SettlementMetrics = { steps: 0 };
      expect(findStratificationCycle([carrier, ...targets], metrics)).toBeUndefined();
      return metrics.steps;
    };

    const idThenTag = stepsFor({ ids: ['target'], tags: ['shared'] });
    const tagThenId = stepsFor({ tags: ['shared'], ids: ['target'] });
    expect(idThenTag).toBe(tagThenId);
    expect(idThenTag).toBeLessThan(7_000);
  });

  it('matches the independent reference and oracle on 4,000 seeded sets', () => {
    let seed = 5;
    let multiClaimSets = 0;
    const rnd = (n: number): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor((seed / 4294967296) * n);
    };
    const pick = <T>(values: readonly T[]): T => values[rnd(values.length)] as T;
    const toRule = (reference: ReferenceRule): Rule => {
      const exceptions = reference.exc.map((exception): RuleException =>
        exception.kind === 'sc'
          ? { kind: 'shortCircuit', output: exception.out, value: exception.v }
          : exception.kind === 'inhibit'
            ? { kind: 'inhibit', targets: { ids: exception.t } }
            : { kind: 'substitute', targets: { ids: exception.t }, params: { value: exception.v } },
      );
      return {
        id: reference.id,
        version: 1,
        priority: reference.prio,
        ...(reference.group === undefined ? {} : { dominanceGroup: reference.group }),
        output: reference.out,
        effectiveFrom: new Date('2024-01-01'),
        effectiveUntil: null,
        tags: [],
        dimensions: {},
        params: {},
        model: exceptions.length > 0 ? EXCEPTION_MODEL : 'm',
        exceptions,
        checksum: '',
      } as Rule;
    };
    const rivalsForTest = (
      a: ReferenceRule,
      b: ReferenceRule,
      rules: readonly ReferenceRule[],
      cancelled: (id: string) => boolean,
    ): boolean =>
      a !== b &&
      a.prio === b.prio &&
      (a.exc.some(
        (left) =>
          left.kind === 'sc' &&
          b.exc.some((right) => right.kind === 'sc' && right.out === left.out),
      ) ||
        a.exc.some(
          (left) =>
            left.kind === 'sub' &&
            b.exc.some(
              (right) =>
                right.kind === 'sub' &&
                right.v !== left.v &&
                right.t.some(
                  (id) =>
                    left.t.includes(id) &&
                    id !== a.id &&
                    id !== b.id &&
                    // a dispute over a rule that is cancelled for certain is no dispute (F1)
                    !cancelled(id) &&
                    rules.some((candidate) => candidate.id === id && candidate.exc.length === 0),
                ),
            ),
        ));
    const checkAgainstReference = (
      references: ReferenceRule[],
      actualRules: Rule[],
      actual: ReturnType<typeof settle>,
      expected: ReturnType<typeof referenceSettle>,
    ): void => {
      for (const rule of references.filter((candidate) => candidate.cond !== false)) {
        const actualRule = actualRules.find((candidate) => candidate.id === rule.id) as Rule;
        const expectedState = expected.base.get(rule)!;
        const actualState = actual.states.get(actualRule)!;
        expect(
          actualState.state,
          JSON.stringify({ references, rule, expectedState, actualState }),
        ).toBe(expectedState.s);
        expect(actualState.reason).toBe(expectedState.why);
        expect(
          actualState.winner?.id ?? actualState.holder?.id,
          `${rule.id} expected winner ${expectedState.by?.id ?? 'none'} in ${JSON.stringify(references)}`,
        ).toBe(expectedState.by?.id);
        expect(actual.force.get(actualRule)).toBe(expected.force.get(rule));
        expect(actual.fire.get(actualRule)).toBe(expected.fire.get(rule));
        expect(actual.effect.get(actualRule)).toBe(
          expected.force.get(rule) === undefined ? undefined : expected.fire.get(rule),
        );
      }
    };

    for (let i = 0; i < 4_000; i += 1) {
      const count = 3 + rnd(4);
      const ids = 'ABCDEF'.slice(0, count).split('');
      const references: ReferenceRule[] = ids.map((id) => ({
        id,
        prio: 1 + rnd(4),
        ...(rnd(3) === 0 ? { group: pick(['g', 'h']) } : {}),
        out: pick(['x', 'y', 'z']),
        cond: pick([true, true, 'u']),
        exc: [],
      }));
      for (const rule of references) {
        while (rnd(5) < 2) {
          rule.exc.push(
            pick([0, 0, 1, 2]) === 2
              ? { kind: 'sc', out: pick(['x', 'y', 'z']), v: rnd(2) }
              : {
                  kind: pick(['inhibit', 'inhibit', 'sub']),
                  t: ids.filter((id) => id !== rule.id && rnd(3) === 0),
                  v: rnd(2),
                },
          );
        }
      }
      if (i % 4 === 0) {
        const first = references[0] as ReferenceRule;
        const target = references[1] as ReferenceRule;
        const second = references[2] as ReferenceRule;
        first.cond = true;
        delete first.group;
        first.prio = 2;
        first.exc = [
          { kind: 'sub', t: [target.id], v: 0 },
          { kind: 'sub', t: [target.id], v: 1 },
        ];
        target.cond = true;
        delete target.group;
        target.exc = [];
        second.cond = true;
        delete second.group;
        second.prio = 2;
        second.exc = [{ kind: 'sub', t: [target.id], v: 0 }];
        multiClaimSets += 1;
      }
      const actualRules = references.map(toRule);
      const expectedCycle = referenceStaticCycle(references);
      expect(staticCycle(actualRules), JSON.stringify({ references, expectedCycle })).toBe(
        expectedCycle,
      );
      if (expectedCycle) continue;
      const failures = new Set<Rule>();
      const expectedFailures = new Set(
        references.filter((rule) => [...failures].some((candidate) => candidate.id === rule.id)),
      );
      const expected = referenceSettle(references, expectedFailures);
      const actual = settle(
        actualRules.map((rule, index) => ({
          rule,
          c: references[index]!.cond === 'u' ? undefined : 1,
        })),
        failures,
      );
      checkAgainstReference(references, actualRules, actual, expected);
      const selected = (
        carrier: ReferenceRule,
        kind: 'inhibit' | 'sub',
        target: ReferenceRule,
      ): boolean =>
        carrier !== target &&
        carrier.exc.some((exception) => exception.kind === kind && exception.t.includes(target.id));
      for (const rule of references.filter((candidate) => candidate.cond !== false)) {
        const actualRule = actualRules.find((candidate) => candidate.id === rule.id) as Rule;
        const state = actual.states.get(actualRule)!;
        const isFired = actual.fire.get(actualRule) === 1;
        if (rule.exc.length > 0 && state.state === 'out') expect(isFired).toBe(false);
        if (rule.exc.length > 0 && state.state === 'pending' && isFired) {
          expect(['PENDING_CARRIER', 'PENDING_DOMINANT']).not.toContain(
            state.reason && state.reason,
          );
        }
        if (state.reason === 'PENDING_CARRIER' && state.holder !== undefined) {
          const holderState = actual.states.get(state.holder)!;
          expect(holderState.state).toBe('pending');
          expect(actual.fire.get(state.holder)).not.toBe(1);
        }
        if (isFired && rule.group !== undefined) {
          for (const member of references.filter(
            (candidate) =>
              candidate !== rule && candidate.group === rule.group && candidate.prio > rule.prio,
          )) {
            const memberRule = actualRules.find((candidate) => candidate.id === member.id) as Rule;
            expect(['INHIBITED', 'RULE_CONFLICT']).toContain(actual.states.get(memberRule)!.reason);
          }
        }
        if (isFired) {
          for (const other of references.filter(
            (candidate) =>
              actual.fire.get(actualRules.find((r) => r.id === candidate.id) as Rule) === 1,
          )) {
            if (other === rule || other.prio !== rule.prio) continue;
            expect(
              rivalsForTest(rule, other, references, (id) => {
                const target = actualRules.find((candidate) => candidate.id === id) as Rule;
                return actual.states.get(target)?.reason === 'INHIBITED';
              }),
            ).toBe(false);
          }
          for (const other of references) {
            if (other !== rule && selected(rule, 'inhibit', other)) {
              expect(
                actual.fire.get(actualRules.find((candidate) => candidate.id === other.id) as Rule),
              ).not.toBe(1);
            }
          }
        }
        if (state.reason === 'DOMINATED') {
          expect(state.winner).toBeDefined();
          expect(state.winner!.dominanceGroup).toBe(rule.group);
          expect(state.winner!.priority).toBeGreaterThan(rule.prio);
        }
        if (state.reason === 'RULE_CONFLICT' && state.winner !== undefined) {
          expect(state.winner.dominanceGroup).toBe(rule.group);
          expect(state.winner.priority).toBe(rule.prio);
        }
        if (state.state === 'live' && rule.group !== undefined) {
          for (const member of actualRules) {
            if (
              member !== actualRule &&
              member.dominanceGroup === rule.group &&
              member.priority >= rule.prio
            ) {
              expect(actual.states.get(member)!.state).toBe('out');
            }
          }
        }
      }

      const unknown = references.filter(
        (rule) =>
          rule.cond === 'u' ||
          [...failures].some((candidate) => candidate.id === rule.id && rule.exc.length === 0),
      );
      for (let worldBits = 0; worldBits < 1 << unknown.length; worldBits += 1) {
        const world = references.map((rule) => {
          const index = unknown.indexOf(rule);
          return index < 0 ? rule : { ...rule, cond: ((worldBits >> index) & 1) === 1 };
        });
        const worldResult = referenceSettle(world);
        for (const rule of references.filter((candidate) => candidate.cond !== false)) {
          const actualRule = actualRules.find((candidate) => candidate.id === rule.id) as Rule;
          const state = actual.states.get(actualRule)!;
          const worldState = worldResult.base.get(
            world.find((candidate) => candidate.id === rule.id)!,
          );
          if (state.state === 'live') {
            expect(
              worldState?.s,
              `${rule.id} missing world state original=${JSON.stringify(references)} world=${JSON.stringify(world)} actual=${JSON.stringify(actual.states.get(actualRule))} expected=${JSON.stringify(expected.base.get(rule))}`,
            ).toBe('live');
          }
          if (state.state === 'out')
            expect(
              worldState?.s,
              JSON.stringify({ references, world, rule, state, worldState }),
            ).not.toBe('live');
          if (actual.fire.get(actualRule) === 1) {
            expect(worldResult.fired.some((candidate) => candidate.id === rule.id)).toBe(true);
          }
        }
        for (const group of ['g', 'h']) {
          const members = [...worldResult.base].filter(
            ([rule, state]) =>
              rule.group === group &&
              state.why !== 'INHIBITED' &&
              !(state.why === 'RULE_CONFLICT' && !state.tie),
          );
          if (members.length > 0) {
            expect(
              members.filter(
                ([, state]) => !['DOMINATED', 'RULE_CONFLICT'].includes(state.why ?? ''),
              ).length,
            ).toBe(1);
          }
        }
        for (const [, state] of worldResult.base) expect(state.s).not.toBe('pending');
      }
      const reversed = settle(
        [...actualRules].reverse().map((rule) => ({
          rule,
          c: references.find((candidate) => candidate.id === rule.id)!.cond === 'u' ? undefined : 1,
        })),
        failures,
      );
      expect([...reversed.states].map(([rule, state]) => [rule.id, state])).toEqual(
        [...actual.states].map(([rule, state]) => [rule.id, state]),
      );
    }
    expect(multiClaimSets).toBe(1_000);
  }, 20_000);

  it('matches a reference with its own selectors on 4,000 random sets', () => {
    runSelectorOracle(4_000, 11);
  }, 60_000);
});
