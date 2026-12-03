import { expect } from 'vitest';
import { EXCEPTION_MODEL } from '@run-iq/spec';
import type { DimensionSpec, RuleException, RuleSelector } from '@run-iq/spec';
import type { Rule } from '../../src/types/rule.js';
import { settle, staticCycle } from '../../src/engine/settlement.js';

type RefCondition = true | false | 'u';
type RefSelector = Pick<RuleSelector, 'ids' | 'tags' | 'outputs' | 'models' | 'ruleSets'> & {
  dimensions?: Record<string, DimensionSpec>;
};
type RefException =
  | { kind: 'shortCircuit'; output: string; value: number }
  | { kind: 'inhibit'; targets: RefSelector }
  | { kind: 'substitute'; targets: RefSelector; params: Record<string, number> };

interface ReferenceRule {
  id: string;
  version: number;
  ruleSet: string;
  priority: number;
  group?: string;
  output?: string;
  tags: string[];
  dimensions: Record<string, DimensionSpec>;
  model: string;
  cond: RefCondition;
  exceptions: RefException[];
}

interface ReferenceState {
  s: 'live' | 'out' | 'pending';
  why?: string;
  by?: ReferenceRule | undefined;
}

interface ReferenceResult {
  readonly states: ReadonlyMap<ReferenceRule, ReferenceState>;
  readonly force: ReadonlyMap<ReferenceRule, number | undefined>;
  readonly fire: ReadonlyMap<ReferenceRule, number | undefined>;
  readonly effect: ReadonlyMap<ReferenceRule, number | undefined>;
}

const LOCAL_RULE_SET = 'local';
const DEFAULT_OUTPUT = 'value';

const ruleSetOf = (rule: ReferenceRule): string => rule.ruleSet;
const qualified = (ruleSet: string, name: string): string =>
  name.includes(':') ? name : ruleSet === LOCAL_RULE_SET ? name : `${ruleSet}:${name}`;
const compare = (a: ReferenceRule, b: ReferenceRule): number =>
  b.priority - a.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : a.version - b.version);
const before = (a: ReferenceRule, b: ReferenceRule): boolean => compare(a, b) < 0;

const not = (value: number | undefined): number | undefined =>
  value === undefined ? undefined : 1 - value;
const or = (values: readonly (number | undefined)[]): number | undefined =>
  values.some((value) => value === 1)
    ? 1
    : values.some((value) => value === undefined)
      ? undefined
      : 0;
const and = (values: readonly (number | undefined)[]): number | undefined =>
  not(or(values.map(not)));

function sameDimension(left: DimensionSpec, right: DimensionSpec): boolean {
  // one meaning, several spellings: a lone value, order, duplicates, defaults that are written
  const form = (spec: DimensionSpec): string => {
    if (typeof spec === 'string') return JSON.stringify(['', [spec], [], 'any']);
    const set = (values: readonly string[] | undefined): string[] => [...new Set(values)].sort();
    return JSON.stringify([spec.ref ?? '', set(spec.anyOf), set(spec.except), spec.match ?? 'any']);
  };
  return form(left) === form(right);
}

function matchesSelector(
  target: ReferenceRule,
  selector: RefSelector,
  carrier: ReferenceRule,
): boolean {
  const hasField = [
    selector.ids,
    selector.tags,
    selector.outputs,
    selector.models,
    selector.dimensions,
  ].some((value) => (value instanceof Array ? value.length > 0 : value !== undefined));
  if (!hasField) return false;
  const targetSet = ruleSetOf(target);
  const ownSet = ruleSetOf(carrier);
  const selectedSets = selector.ruleSets?.length ? selector.ruleSets : [ownSet];
  if (!selectedSets.includes(targetSet)) return false;
  if (
    selector.ids?.length &&
    !selector.ids.some((id) => qualified(ownSet, id) === qualified(targetSet, target.id))
  ) {
    return false;
  }
  if (selector.tags?.length && !selector.tags.some((tag) => target.tags.includes(tag)))
    return false;
  if (
    selector.outputs?.length &&
    !selector.outputs.some(
      (output) =>
        qualified(ownSet, output) === qualified(targetSet, target.output ?? DEFAULT_OUTPUT),
    )
  ) {
    return false;
  }
  if (selector.models?.length && !selector.models.includes(target.model)) return false;
  if (selector.dimensions !== undefined) {
    for (const [key, value] of Object.entries(selector.dimensions)) {
      if (!Object.hasOwn(target.dimensions, key)) return false;
      if (!sameDimension(target.dimensions[key] as DimensionSpec, value)) return false;
    }
  }
  return true;
}

function selects(
  carrier: ReferenceRule,
  exception: Extract<RefException, { kind: 'inhibit' | 'substitute' }>,
  target: ReferenceRule,
): boolean {
  if (carrier === target) return false;
  if (exception.kind === 'substitute' && target.model === EXCEPTION_MODEL) return false;
  if (target.model === EXCEPTION_MODEL && exception.targets.outputs?.length) return false;
  return matchesSelector(target, exception.targets, carrier);
}

function substitutionClass(
  carrier: ReferenceRule,
  target: ReferenceRule,
  key: string,
): string | ReferenceRule | undefined {
  const values = new Set<string>();
  for (const exception of carrier.exceptions) {
    if (exception.kind !== 'substitute' || !Object.hasOwn(exception.params, key)) continue;
    if (selects(carrier, exception, target)) values.add(String(exception.params[key]));
  }
  if (values.size === 0) return undefined;
  return values.size > 1 ? carrier : [...values][0];
}

function rivals(a: ReferenceRule, b: ReferenceRule, rules: readonly ReferenceRule[]): boolean {
  if (a === b || a.priority !== b.priority) return false;
  const aShortCircuits = a.exceptions.filter(
    (exception): exception is Extract<RefException, { kind: 'shortCircuit' }> =>
      exception.kind === 'shortCircuit',
  );
  const bShortCircuits = b.exceptions.filter(
    (exception): exception is Extract<RefException, { kind: 'shortCircuit' }> =>
      exception.kind === 'shortCircuit',
  );
  if (
    aShortCircuits.some((left) =>
      bShortCircuits.some(
        (right) => qualified(ruleSetOf(a), left.output) === qualified(ruleSetOf(b), right.output),
      ),
    )
  ) {
    return true;
  }
  const targets = rules.filter((rule) => rule.model !== EXCEPTION_MODEL);
  const keys = new Set<string>();
  for (const rule of [a, b]) {
    for (const exception of rule.exceptions) {
      if (exception.kind === 'substitute') {
        for (const key of Object.keys(exception.params)) keys.add(key);
      }
    }
  }
  for (const target of targets) {
    for (const key of keys) {
      const left = substitutionClass(a, target, key);
      const right = substitutionClass(b, target, key);
      if (left !== undefined && right !== undefined && left !== right) return true;
    }
  }
  return false;
}

function shortCircuitRivals(a: ReferenceRule, b: ReferenceRule): boolean {
  return a.exceptions.some(
    (left) =>
      left.kind === 'shortCircuit' &&
      b.exceptions.some(
        (right) =>
          right.kind === 'shortCircuit' &&
          qualified(ruleSetOf(a), left.output) === qualified(ruleSetOf(b), right.output),
      ),
  );
}

function disputed(
  a: ReferenceRule,
  b: ReferenceRule,
  rules: readonly ReferenceRule[],
): ReferenceRule[] {
  const keys = [a, b].flatMap((rule) =>
    rule.exceptions.flatMap((e) => (e.kind === 'substitute' ? Object.keys(e.params) : [])),
  );
  return rules.filter(
    (target) =>
      target.model !== EXCEPTION_MODEL &&
      keys.some((key) => {
        const left = substitutionClass(a, target, key);
        const right = substitutionClass(b, target, key);
        return left !== undefined && right !== undefined && left !== right;
      }),
  );
}

function inhibitsAbove(
  carriers: readonly ReferenceRule[],
  priority: number,
  target: ReferenceRule,
): ReferenceRule[] {
  return carriers.filter(
    (carrier) =>
      carrier.priority > priority &&
      carrier.exceptions.some((e) => e.kind === 'inhibit' && selects(carrier, e, target)),
  );
}

function reads(
  x: ReferenceRule,
  rules: readonly ReferenceRule[],
  carriers: readonly ReferenceRule[],
): Set<ReferenceRule> {
  const on = new Set(
    carriers.filter(
      (carrier) =>
        before(carrier, x) &&
        (carrier.exceptions.some(
          (exception) => exception.kind === 'inhibit' && selects(carrier, exception, x),
        ) ||
          x.exceptions.some(
            (exception) => exception.kind === 'inhibit' && selects(x, exception, carrier),
          )),
    ),
  );
  for (const carrier of carriers)
    if (rivals(carrier, x, rules) && before(carrier, x)) {
      on.add(carrier);
      if (!shortCircuitRivals(carrier, x)) {
        for (const target of disputed(carrier, x, rules))
          for (const holder of inhibitsAbove(carriers, x.priority, target)) on.add(holder);
      }
    }
  if (x.group !== undefined) {
    for (const member of rules) {
      if (member === x || member.group !== x.group || member.priority < x.priority) continue;
      for (const carrier of carriers) {
        if (
          carrier !== member &&
          carrier.exceptions.some(
            (exception) =>
              exception.kind === 'inhibit' &&
              selects(carrier, exception, member) &&
              !(member.exceptions.length > 0 && before(member, carrier)),
          )
        ) {
          on.add(carrier);
        }
      }
      if (member.exceptions.length > 0) on.add(member);
    }
  }
  return on;
}

function referenceStaticCycle(rules: readonly ReferenceRule[]): boolean {
  const carriers = rules.filter((rule) => rule.exceptions.length > 0);
  const readsByCarrier = new Map(
    carriers.map((carrier) => [carrier, reads(carrier, rules, carriers)]),
  );
  const done = new Set<ReferenceRule>();
  for (let grew = true; grew;) {
    grew = false;
    for (const carrier of carriers) {
      if (done.has(carrier)) continue;
      if ([...(readsByCarrier.get(carrier) ?? [])].every((dependency) => done.has(dependency))) {
        done.add(carrier);
        grew = true;
      }
    }
  }
  return done.size !== carriers.length;
}

function referenceSettle(
  all: readonly ReferenceRule[],
  failures: ReadonlySet<ReferenceRule> = new Set(),
): ReferenceResult {
  const rules = all.filter((rule) => rule.cond !== false).sort(compare);
  const carriers = rules.filter((rule) => rule.exceptions.length > 0);
  const condition = (rule: ReferenceRule): number | undefined =>
    rule.cond === 'u' ? undefined : 1;
  const fire = new Map<ReferenceRule, number | undefined>();
  const force = new Map<ReferenceRule, number | undefined>();
  const conflict = new Map<ReferenceRule, number | undefined>();
  const effect = (carrier: ReferenceRule): number | undefined =>
    force.get(carrier) === undefined ? undefined : fire.get(carrier);
  const contested = (a: ReferenceRule, b: ReferenceRule): number | undefined =>
    or(
      disputed(a, b, rules).map((target) =>
        and([
          condition(target) === 1 && failures.has(target) ? undefined : condition(target),
          not(or(inhibitsAbove(carriers, b.priority, target).map(effect))),
        ]),
      ),
    );
  const inhibitors = (target: ReferenceRule): ReferenceRule[] =>
    carriers.filter(
      (carrier) =>
        carrier.exceptions.some(
          (exception) => exception.kind === 'inhibit' && selects(carrier, exception, target),
        ) && !(target.exceptions.length > 0 && before(target, carrier)),
    );
  const inhibited = (target: ReferenceRule): number | undefined =>
    or(inhibitors(target).map(effect));
  const alive = (target: ReferenceRule): number | undefined => {
    if (
      target.exceptions.length > 0 &&
      conflict.get(target) === 1 &&
      force.get(target) === undefined
    ) {
      return undefined;
    }
    const value = and([
      condition(target),
      not(inhibited(target)),
      not(conflict.get(target) ?? (target.exceptions.length > 0 ? undefined : 0)),
    ]);
    return value === 1 && failures.has(target) ? undefined : value;
  };
  const beaten = (target: ReferenceRule): number | undefined => {
    if (target.group === undefined) return 0;
    return or(
      rules
        .filter(
          (member) =>
            member !== target &&
            member.group === target.group &&
            member.priority >= target.priority,
        )
        .map((member) => {
          const value = alive(member);
          if (member.priority > target.priority) return value;
          if (value === 1 && !before(member, target)) return 0;
          return value === 1 && condition(target) === undefined ? undefined : value;
        }),
    );
  };
  const inhibitedBefore = (target: ReferenceRule): number | undefined =>
    or(
      carriers
        .filter(
          (carrier) =>
            before(carrier, target) &&
            carrier.exceptions.some(
              (exception) => exception.kind === 'inhibit' && selects(carrier, exception, target),
            ),
        )
        .map(effect),
    );

  for (let grew = true; grew;) {
    grew = false;
    for (const carrier of carriers) {
      const nextForce = and([
        condition(carrier),
        not(inhibitedBefore(carrier)),
        not(beaten(carrier)),
      ]);
      if (nextForce !== undefined && force.get(carrier) === undefined) {
        force.set(carrier, nextForce);
        grew = true;
      }
      const nextConflict = or([
        ...carriers
          .filter(
            (other) =>
              before(other, carrier) &&
              carrier.exceptions.some(
                (exception) => exception.kind === 'inhibit' && selects(carrier, exception, other),
              ),
          )
          .map((other) => fire.get(other)),
        ...carriers
          .filter((other) => rivals(other, carrier, rules) && before(other, carrier))
          .map((other) =>
            shortCircuitRivals(other, carrier)
              ? fire.get(other)
              : and([fire.get(other), contested(other, carrier)]),
          ),
      ]);
      if (nextConflict !== undefined && conflict.get(carrier) === undefined) {
        conflict.set(carrier, nextConflict);
        grew = true;
      }
      const nextFire = and([force.get(carrier), not(conflict.get(carrier))]);
      if (nextFire !== undefined && fire.get(carrier) === undefined) {
        fire.set(carrier, nextFire);
        grew = true;
      }
    }
  }

  const states = new Map<ReferenceRule, ReferenceState>();
  for (const rule of rules) {
    const isFired = fire.get(rule) === 1;
    const holders = carriers.filter(
      (carrier) =>
        effect(carrier) === undefined &&
        carrier.exceptions.some(
          (exception) =>
            (exception.kind === 'inhibit' || exception.kind === 'substitute') &&
            selects(carrier, exception, rule),
        ),
    );
    const b = beaten(rule);
    const h = inhibited(rule);
    if (h === 1) {
      states.set(rule, {
        s: 'out',
        why: 'INHIBITED',
        by: inhibitors(rule).find((carrier) => fire.get(carrier) === 1),
      });
    } else if (b === 1) {
      const winner = rules.find(
        (member) =>
          member !== rule &&
          member.group === rule.group &&
          before(member, rule) &&
          alive(member) === 1,
      );
      states.set(rule, {
        s: 'out',
        why: winner?.priority === rule.priority ? 'RULE_CONFLICT' : 'DOMINATED',
        by: winner,
      });
    } else if (rule.exceptions.length > 0 && force.get(rule) === 1 && conflict.get(rule) === 1) {
      states.set(rule, { s: 'out', why: 'RULE_CONFLICT' });
    } else if (rule.cond === 'u') {
      states.set(rule, { s: 'pending', why: 'UNDETERMINED' });
    } else if (isFired && holders.length > 0) {
      states.set(rule, { s: 'pending', why: 'UNDETERMINED', by: holders[0] });
    } else if (holders.length > 0) {
      states.set(rule, { s: 'pending', why: 'PENDING_CARRIER', by: holders[0] });
    } else if (b === undefined) {
      states.set(rule, {
        s: 'pending',
        why: 'PENDING_DOMINANT',
        by: rules.find(
          (member) =>
            member !== rule &&
            member.group === rule.group &&
            member.priority >= rule.priority &&
            alive(member) === undefined,
        ),
      });
    } else if (rule.exceptions.length > 0 && conflict.get(rule) === 1) {
      states.set(rule, { s: 'out', why: 'RULE_CONFLICT' });
    } else if (rule.exceptions.length > 0 && conflict.get(rule) === undefined) {
      states.set(rule, { s: 'pending', why: 'UNDETERMINED' });
    } else {
      states.set(rule, { s: 'live' });
    }
  }
  return {
    states,
    force,
    fire,
    effect: new Map(carriers.map((carrier) => [carrier, effect(carrier)])),
  };
}

function toRule(reference: ReferenceRule): Rule {
  const exceptions = reference.exceptions.map((exception): RuleException =>
    exception.kind === 'shortCircuit'
      ? { kind: 'shortCircuit', output: exception.output, value: exception.value }
      : exception.kind === 'inhibit'
        ? { kind: 'inhibit', targets: exception.targets }
        : { kind: 'substitute', targets: exception.targets, params: exception.params },
  );
  return {
    id: reference.id,
    version: reference.version,
    priority: reference.priority,
    ...(reference.ruleSet === LOCAL_RULE_SET ? {} : { ruleSet: reference.ruleSet }),
    ...(reference.group === undefined ? {} : { dominanceGroup: reference.group }),
    ...(reference.output === undefined ? {} : { output: reference.output }),
    effectiveFrom: new Date('2024-01-01'),
    effectiveUntil: null,
    tags: reference.tags,
    dimensions: reference.dimensions,
    params: {},
    model: reference.model,
    ...(exceptions.length === 0 ? {} : { exceptions }),
    checksum: '',
  } as Rule;
}

function checkResults(
  references: readonly ReferenceRule[],
  actualRules: readonly Rule[],
  actual: ReturnType<typeof settle>,
  expected: ReferenceResult,
): void {
  const actualFor = (reference: ReferenceRule): Rule =>
    actualRules[references.indexOf(reference)] as Rule;
  for (let index = 0; index < references.length; index += 1) {
    const reference = references[index] as ReferenceRule;
    const actualRule = actualRules[index] as Rule;
    const expectedState = expected.states.get(reference) as ReferenceState;
    const actualState = actual.states.get(actualRule);
    expect(
      actualState,
      JSON.stringify({ references, reference, expectedState, actualState }),
    ).toBeDefined();
    const context = JSON.stringify({ index, reference, expectedState, actualState, references });
    expect(actualState!.state, context).toBe(expectedState.s);
    expect(actualState!.reason, context).toBe(expectedState.why);
    const expectedBy = expectedState.by === undefined ? undefined : actualFor(expectedState.by);
    expect(actualState!.winner ?? actualState!.holder).toBe(expectedBy);
    expect(actual.force.get(actualRule)).toBe(expected.force.get(reference));
    expect(actual.fire.get(actualRule)).toBe(expected.fire.get(reference));
    expect(actual.effect.get(actualRule)).toBe(expected.effect.get(reference));
  }
}

interface Coverage {
  compared: number;
  loops: number;
  distinct: number;
  kinds: Record<string, number>;
}

/** Floors for each 1,000 sets: below one, the generator no longer makes what the test is for. */
const FLOORS: Readonly<Record<string, number>> = {
  'rule set: several': 400,
  'rule set: one id in two': 100,
  'carrier: several values': 40,
  'group: with a carrier': 150,
  'group: without a carrier': 100,
  'condition: unknown': 400,
  'condition: failure': 100,
  'selector: ids': 250,
  'selector: tags': 250,
  'selector: outputs': 150,
  'selector: models': 150,
  'selector: ruleSets': 250,
  'selector: dimensions': 150,
  'selector: one dimension, two spellings': 20,
  'selector: two fields': 300,
  'target: exception rule': 100,
  'target: exception rule under outputs': 15,
  'state: live': 400,
  'state: out INHIBITED': 100,
  'state: out DOMINATED': 25,
  'state: out RULE_CONFLICT': 25,
  'state: pending UNDETERMINED': 300,
  'state: pending PENDING_CARRIER': 80,
  'state: pending PENDING_DOMINANT': 25,
};

/** Random sets over every kind of selector, compared with a reference that matches on its own. */
export function runSelectorOracle(iterations: number, seedStart: number): Coverage {
  let seed = seedStart;
  const rnd = (limit: number): number => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((seed / 4_294_967_296) * limit);
  };
  const pick = <T>(values: readonly T[]): T => values[rnd(values.length)] as T;
  const coverage: Coverage = { compared: 0, loops: 0, distinct: 0, kinds: {} };
  const seen = new Set<string>();
  const REGIONS: readonly DimensionSpec[] = [
    'eu',
    'us',
    { anyOf: ['eu'] },
    { anyOf: ['us', 'us'] },
    { anyOf: ['eu', 'us'] },
    { anyOf: ['us', 'eu'], match: 'any' },
    { anyOf: ['eu', 'us'], except: [] },
    { anyOf: ['eu', 'us'], match: 'all' },
  ];
  const selectorOf = (rules: readonly ReferenceRule[]): RefSelector => {
    const selector: RefSelector = {};
    const fields = rnd(3) === 0 ? 2 : 1;
    for (let field = 0; field < fields; field += 1) {
      switch (rnd(5)) {
        case 0: {
          const aim = pick(rules);
          selector.ids = [rnd(3) === 0 ? qualified(aim.ruleSet, aim.id) : aim.id];
          break;
        }
        case 1:
          selector.tags = [pick(['t', 'u'])];
          break;
        case 2:
          selector.outputs = [pick(['x', 'y', 'p:x'])];
          break;
        case 3:
          selector.models = [pick(['m', 'n', EXCEPTION_MODEL])];
          break;
        default:
          selector.dimensions = { region: pick(REGIONS) };
      }
    }
    if (rnd(2) === 0) {
      selector.ruleSets = rnd(3) === 0 ? ['local', 'p'] : [pick(['local', 'p', 'q'])];
    }
    return selector;
  };
  for (let set = 0; set < iterations; set += 1) {
    const size = 3 + rnd(5);
    const references: ReferenceRule[] = [];
    const identities = new Set<string>();
    while (references.length < size) {
      const ruleSet = pick(['local', 'local', 'p', 'q']);
      const id = pick('ABCDE'.split(''));
      const identity = `${ruleSet}:${id}`;
      if (identities.has(identity)) continue;
      identities.add(identity);
      references.push({
        id,
        // the engine refuses two rules of one id and version, whatever their rule sets
        version: 1 + references.filter((other) => other.id === id).length,
        ruleSet,
        priority: 1 + rnd(4),
        ...(rnd(3) === 0 ? { group: pick(['g', 'h']) } : {}),
        ...(rnd(5) === 0 ? {} : { output: pick(['x', 'y']) }),
        tags: pick([[], ['t'], ['u'], ['t', 'u']]),
        dimensions: rnd(3) === 0 ? {} : { region: pick(REGIONS) },
        model: pick(['m', 'm', 'n']),
        cond: pick([true, true, 'u'] as const),
        exceptions: [],
      });
    }
    for (const rule of references) {
      if (rnd(5) < 2) {
        rule.model = EXCEPTION_MODEL;
        do {
          const roll = rnd(6);
          if (roll === 0) {
            rule.exceptions.push({
              kind: 'shortCircuit',
              output: pick(['x', 'y', 'p:x']),
              value: rnd(2),
            });
          } else if (roll < 4) {
            rule.exceptions.push({ kind: 'inhibit', targets: selectorOf(references) });
          } else {
            const targets = selectorOf(references);
            rule.exceptions.push({ kind: 'substitute', targets, params: { rate: rnd(3) } });
            if (rnd(2) === 0)
              rule.exceptions.push({ kind: 'substitute', targets, params: { rate: rnd(3) } });
          }
        } while (rnd(3) === 0);
      }
    }
    const failures = new Set(
      references.filter((rule) => rule.exceptions.length === 0 && rnd(8) === 0),
    );
    const actualRules = references.map(toRule);
    const actualFailures = new Set(
      [...failures].map((rule) => actualRules[references.indexOf(rule)] as Rule),
    );
    const expectedCycle = referenceStaticCycle(references);
    expect(staticCycle(actualRules), JSON.stringify(references)).toBe(expectedCycle);
    if (expectedCycle) {
      coverage.loops += 1;
      continue;
    }
    coverage.compared += 1;
    seen.add(JSON.stringify([references, [...failures].map((rule) => references.indexOf(rule))]));
    const expected = referenceSettle(references, failures);
    const settled = settle(
      actualRules.map((rule, index) => ({
        rule,
        c: references[index]!.cond === 'u' ? undefined : 1,
      })),
      actualFailures,
    );
    checkResults(references, actualRules, settled, expected);

    const kinds = new Set<string>();
    const has = (kind: string, holds: boolean): void => {
      if (holds) kinds.add(kind);
    };
    has('rule set: several', new Set(references.map((rule) => rule.ruleSet)).size > 1);
    has('rule set: one id in two', new Set(references.map((r) => r.id)).size < references.length);
    has(
      'condition: unknown',
      references.some((rule) => rule.cond === 'u'),
    );
    has('condition: failure', failures.size > 0);
    for (const rule of references) {
      if (rule.group !== undefined) {
        const members = references.filter((member) => member.group === rule.group);
        const carrier = members.some((member) => member.exceptions.length > 0);
        has('group: with a carrier', members.length > 1 && carrier);
        has('group: without a carrier', members.length > 1 && !carrier);
      }
      for (const exception of rule.exceptions) {
        if (exception.kind === 'shortCircuit') continue;
        const named = Object.keys(exception.targets);
        for (const field of named) kinds.add(`selector: ${field}`);
        if (exception.targets.dimensions !== undefined) {
          const wanted = exception.targets.dimensions;
          has(
            'selector: one dimension, two spellings',
            references.some(
              (target) =>
                target.dimensions['region'] !== undefined &&
                JSON.stringify(target.dimensions['region']) !== JSON.stringify(wanted['region']) &&
                matchesSelector(target, exception.targets, rule),
            ),
          );
        }
        has('selector: two fields', named.filter((field) => field !== 'ruleSets').length > 1);
        for (const target of references) {
          if (target.model !== EXCEPTION_MODEL || target === rule) continue;
          has('target: exception rule', selects(rule, exception, target));
          has(
            'target: exception rule under outputs',
            exception.kind === 'inhibit' &&
              exception.targets.outputs !== undefined &&
              matchesSelector(target, exception.targets, rule),
          );
        }
      }
      for (const target of references) {
        if (target.model === EXCEPTION_MODEL) continue;
        has('carrier: several values', typeof substitutionClass(rule, target, 'rate') === 'object');
      }
      const state = expected.states.get(rule) as ReferenceState;
      kinds.add(`state: ${state.s}${state.why === undefined ? '' : ` ${state.why}`}`);
    }
    for (const kind of kinds) coverage.kinds[kind] = (coverage.kinds[kind] ?? 0) + 1;
  }
  coverage.distinct = seen.size;
  expect(coverage.distinct).toBeGreaterThan(coverage.compared * 0.95);
  for (const [kind, floor] of Object.entries(FLOORS)) {
    expect(coverage.kinds[kind] ?? 0, kind).toBeGreaterThanOrEqual((floor * iterations) / 1_000);
  }
  return coverage;
}
