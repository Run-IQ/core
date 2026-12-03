import { expect } from 'vitest';
import { EXCEPTION_MODEL } from '@run-iq/spec';
import type { RuleException } from '@run-iq/spec';
import type { Rule } from '../../src/types/rule.js';
import { settle, staticCycle } from '../../src/engine/settlement.js';
import {
  settle as referenceSettle,
  staticCycle as referenceStaticCycle,
  type ReferenceRule,
} from './settlementReference.js';

export function runSettlementOracle(iterations: number): void {
  let seed = 5;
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
  ): boolean =>
    a !== b &&
    a.prio === b.prio &&
    (a.exc.some(
      (left) =>
        left.kind === 'sc' && b.exc.some((right) => right.kind === 'sc' && right.out === left.out),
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

  for (let i = 0; i < iterations; i += 1) {
    const count = 2 + rnd(5);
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
        expect(['PENDING_CARRIER', 'PENDING_DOMINANT']).not.toContain(state.reason && state.reason);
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
          expect(rivalsForTest(rule, other, references)).toBe(false);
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

    const unknown = references.filter((rule) => rule.cond === 'u');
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
        if (state.state === 'out' && state.reason !== 'RULE_CONFLICT')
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
            ),
          ).toHaveLength(1);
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
}
