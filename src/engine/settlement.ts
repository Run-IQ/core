import { EXCEPTION_MODEL, LOCAL_RULE_SET, canonicalize, matchesSelector } from '@run-iq/spec';
import type { RuleException, RuleSelector } from '@run-iq/spec';
import type { DimensionSpec } from '@run-iq/spec';
import type { Rule } from '../types/rule.js';
import { exceptionsOf } from '../utils/values.js';
import { compareByPriorityThenIdentity } from './resolveTie.js';

export type SettlementTruth = 1 | 0 | undefined;

export interface SettlementInput {
  readonly rule: Rule;
  readonly c: SettlementTruth;
}

export type SettlementState = 'live' | 'out' | 'pending';
export type SettlementReason =
  | 'INHIBITED'
  | 'DOMINATED'
  | 'RULE_CONFLICT'
  | 'UNDETERMINED'
  | 'PENDING_CARRIER'
  | 'PENDING_DOMINANT';

export interface SettlementRuleState {
  readonly state: SettlementState;
  readonly reason?: SettlementReason;
  readonly winner?: Rule;
  readonly holder?: Rule;
}

export interface SettlementResult {
  readonly states: ReadonlyMap<Rule, SettlementRuleState>;
  readonly force: ReadonlyMap<Rule, SettlementTruth>;
  readonly conflict: ReadonlyMap<Rule, SettlementTruth>;
  readonly fire: ReadonlyMap<Rule, SettlementTruth>;
  readonly effect: ReadonlyMap<Rule, SettlementTruth>;
  readonly fired: readonly Rule[];
}

const before = (a: Rule, b: Rule): boolean => compareByPriorityThenIdentity(a, b) < 0;
const cOf = (input: SettlementInput): SettlementTruth => input.c;

function ruleForSelector(rule: Rule): {
  id: string;
  ruleSet?: string;
  tags: readonly string[];
  dimensions: Readonly<Record<string, DimensionSpec>>;
  output?: string;
  model: string;
} {
  return {
    id: rule.id,
    tags: rule.tags,
    dimensions: rule.dimensions ?? {},
    model: rule.model,
    ...(rule.ruleSet === undefined ? {} : { ruleSet: rule.ruleSet }),
    ...(rule.output === undefined ? {} : { output: rule.output }),
  };
}

/** The one selector operation shared by F1 and the F5 dependency graph. */
export function matchesRuleSelector(target: Rule, selector: RuleSelector, carrier: Rule): boolean {
  if (target.model === EXCEPTION_MODEL && selector.outputs?.length) return false;
  return matchesSelector(ruleForSelector(target), selector, carrier.ruleSet ?? LOCAL_RULE_SET);
}

function selects(carrier: Rule, kind: 'inhibit' | 'substitute', target: Rule): boolean {
  return exceptionsOf(carrier).some(
    (exception) =>
      exception.kind === kind && matchesRuleSelector(target, exception.targets, carrier),
  );
}

function hasShortCircuit(rule: Rule, output: string): boolean {
  return exceptionsOf(rule).some(
    (exception) => exception.kind === 'shortCircuit' && exception.output === output,
  );
}

function hasConflictingSubstitution(
  a: Extract<RuleException, { kind: 'substitute' }>,
  b: Extract<RuleException, { kind: 'substitute' }>,
): boolean {
  return Object.keys(a.params).some(
    (key) =>
      Object.hasOwn(b.params, key) && canonicalize(a.params[key]) !== canonicalize(b.params[key]),
  );
}

function rivals(a: Rule, b: Rule, rules: readonly Rule[]): boolean {
  if (a === b || a.priority !== b.priority) return false;
  const aExceptions = exceptionsOf(a);
  const bExceptions = exceptionsOf(b);
  if (aExceptions.some((left) => left.kind === 'shortCircuit' && hasShortCircuit(b, left.output))) {
    return true;
  }
  return aExceptions.some(
    (left) =>
      left.kind === 'substitute' &&
      bExceptions.some(
        (right) =>
          right.kind === 'substitute' &&
          hasConflictingSubstitution(left, right) &&
          rules.some(
            (target) =>
              target !== a &&
              target !== b &&
              matchesRuleSelector(target, left.targets, a) &&
              matchesRuleSelector(target, right.targets, b),
          ),
      ),
  );
}

function dependenciesOf(x: Rule, rules: readonly Rule[], carriers: readonly Rule[]): Set<Rule> {
  const dependencies = new Set<Rule>();
  for (const carrier of carriers) {
    if (
      (before(carrier, x) && (selects(carrier, 'inhibit', x) || selects(x, 'inhibit', carrier))) ||
      rivals(carrier, x, rules)
    ) {
      dependencies.add(carrier);
    }
  }
  if (x.dominanceGroup !== undefined) {
    for (const member of rules) {
      if (
        member !== x &&
        member.dominanceGroup === x.dominanceGroup &&
        member.priority >= x.priority
      ) {
        if (exceptionsOf(member).length > 0) dependencies.add(member);
        for (const carrier of carriers) {
          if (carrier !== member && selects(carrier, 'inhibit', member)) {
            dependencies.add(carrier);
          }
        }
      }
    }
  }
  return dependencies;
}

function dependencyGraph(rules: readonly Rule[], carriers: readonly Rule[]): Map<Rule, Set<Rule>> {
  return new Map(carriers.map((carrier) => [carrier, dependenciesOf(carrier, rules, carriers)]));
}

function identityLabel(rule: Rule): string {
  return `${rule.id}@${rule.version}`;
}

/** Returns the nodes left behind by the same dependency walk used to settle force. */
export function findStratificationCycle(rules: readonly Rule[]): readonly Rule[] | undefined {
  const ordered = [...rules].sort(compareByPriorityThenIdentity);
  const carriers = ordered.filter((rule) => exceptionsOf(rule).length > 0);
  const graph = dependencyGraph(ordered, carriers);
  const reverse = new Map<Rule, Rule[]>();
  const remaining = new Map<Rule, number>();
  for (const carrier of carriers) {
    remaining.set(carrier, graph.get(carrier)?.size ?? 0);
    for (const dependency of graph.get(carrier) ?? []) {
      const users = reverse.get(dependency);
      if (users === undefined) reverse.set(dependency, [carrier]);
      else users.push(carrier);
    }
  }
  const queue = carriers.filter((carrier) => remaining.get(carrier) === 0);
  for (let index = 0; index < queue.length; index += 1) {
    const settled = queue[index] as Rule;
    for (const user of reverse.get(settled) ?? []) {
      const next = (remaining.get(user) ?? 0) - 1;
      remaining.set(user, next);
      if (next === 0) queue.push(user);
    }
  }
  const processed = new Set(queue);
  const cycle = carriers.filter((carrier) => !processed.has(carrier));
  return cycle.length === 0
    ? undefined
    : cycle.sort((a, b) => {
        const left = identityLabel(a);
        const right = identityLabel(b);
        return left < right ? -1 : left > right ? 1 : 0;
      });
}

export function staticCycle(rules: readonly Rule[]): boolean {
  return findStratificationCycle(rules) !== undefined;
}

const or = (values: readonly SettlementTruth[]): SettlementTruth =>
  values.some((value) => value === 1)
    ? 1
    : values.some((value) => value === undefined)
      ? undefined
      : 0;

const not = (value: SettlementTruth): SettlementTruth =>
  value === undefined ? undefined : ((1 - value) as SettlementTruth);

const and = (values: readonly SettlementTruth[]): SettlementTruth => not(or(values.map(not)));

export function settle(
  inputs: readonly SettlementInput[],
  failures: ReadonlySet<Rule> = new Set(),
): SettlementResult {
  const orderedInputs = [...inputs].sort((a, b) => compareByPriorityThenIdentity(a.rule, b.rule));
  const rules = orderedInputs.map((input) => input.rule);
  const conditions = new Map(orderedInputs.map((input) => [input.rule, cOf(input)]));
  const carriers = rules.filter((rule) => exceptionsOf(rule).length > 0);
  const dependencies = dependencyGraph(rules, carriers);
  const reverse = new Map<Rule, Rule[]>();
  for (const [rule, reads] of dependencies) {
    for (const read of reads) {
      const users = reverse.get(read);
      if (users === undefined) reverse.set(read, [rule]);
      else users.push(rule);
    }
  }

  const force = new Map<Rule, SettlementTruth>();
  const conflict = new Map<Rule, SettlementTruth>();
  const fire = new Map<Rule, SettlementTruth>();
  const effect = new Map<Rule, SettlementTruth>();
  const queue = [...carriers];
  const queued = new Set(carriers);
  const enqueueUsers = (rule: Rule): void => {
    for (const user of reverse.get(rule) ?? []) {
      if (!queued.has(user)) {
        queued.add(user);
        queue.push(user);
      }
    }
  };
  const eff = (carrier: Rule): SettlementTruth =>
    force.get(carrier) === undefined ? undefined : fire.get(carrier);
  const inhibitors = (rule: Rule): Rule[] =>
    carriers.filter(
      (carrier) =>
        selects(carrier, 'inhibit', rule) &&
        !(exceptionsOf(rule).length > 0 && before(rule, carrier)),
    );
  const inhibited = (rule: Rule): SettlementTruth => or(inhibitors(rule).map(eff));
  const alive = (rule: Rule): SettlementTruth => {
    if (
      exceptionsOf(rule).length > 0 &&
      conflict.get(rule) === 1 &&
      force.get(rule) === undefined
    ) {
      return undefined;
    }
    const value = and([
      conditions.get(rule),
      not(inhibited(rule)),
      not(conflict.get(rule) ?? (exceptionsOf(rule).length > 0 ? conflict.get(rule) : 0)),
    ]);
    return value === 1 && failures.has(rule) ? undefined : value;
  };
  const beaten = (rule: Rule): SettlementTruth => {
    if (rule.dominanceGroup === undefined) return 0;
    return or(
      rules
        .filter(
          (member) =>
            member !== rule &&
            member.dominanceGroup === rule.dominanceGroup &&
            member.priority >= rule.priority,
        )
        .map((member) => {
          const aliveMember = alive(member);
          if (member.priority > rule.priority) return aliveMember;
          if (aliveMember === 1 && !before(member, rule)) return 0;
          return aliveMember === 1 && conditions.get(rule) === undefined ? undefined : aliveMember;
        }),
    );
  };
  const inhibitedBefore = (rule: Rule): SettlementTruth =>
    or(
      carriers
        .filter((carrier) => before(carrier, rule) && selects(carrier, 'inhibit', rule))
        .map(eff),
    );

  while (queue.length > 0) {
    const rule = queue.shift() as Rule;
    queued.delete(rule);
    const nextForce = and([conditions.get(rule), not(inhibitedBefore(rule)), not(beaten(rule))]);
    let changed = false;
    if (nextForce !== undefined && force.get(rule) === undefined) {
      force.set(rule, nextForce);
      effect.set(rule, fire.get(rule));
      changed = true;
    }
    const nextConflict = or([
      ...carriers
        .filter((other) => before(other, rule) && selects(rule, 'inhibit', other))
        .map((other) => fire.get(other)),
      ...carriers
        .filter((other) => rivals(other, rule, rules) && before(other, rule))
        .map((other) => fire.get(other)),
    ]);
    if (nextConflict !== undefined && conflict.get(rule) === undefined) {
      conflict.set(rule, nextConflict);
      changed = true;
    }
    const nextFire = and([force.get(rule), not(conflict.get(rule))]);
    if (nextFire !== undefined && fire.get(rule) === undefined) {
      fire.set(rule, nextFire);
      effect.set(rule, force.get(rule) === undefined ? undefined : nextFire);
      changed = true;
    }
    if (changed) enqueueUsers(rule);
  }

  const states = new Map<Rule, SettlementRuleState>();
  const fired = carriers.filter((carrier) => fire.get(carrier) === 1);
  for (const rule of rules) {
    const isFired = fire.get(rule) === 1;
    const holders = carriers.filter(
      (carrier) =>
        fire.get(carrier) !== 1 &&
        eff(carrier) === undefined &&
        (selects(carrier, 'inhibit', rule) || selects(carrier, 'substitute', rule)),
    );
    const b = beaten(rule);
    const h = inhibited(rule);
    if (h === 1 && !isFired) {
      const winner = inhibitors(rule).find((carrier) => fire.get(carrier) === 1);
      states.set(rule, {
        state: 'out',
        reason: 'INHIBITED',
        ...(winner === undefined ? {} : { winner }),
      });
    } else if (b === 1) {
      const winner = rules.find(
        (member) =>
          member !== rule &&
          member.dominanceGroup === rule.dominanceGroup &&
          before(member, rule) &&
          alive(member) === 1,
      );
      states.set(rule, {
        state: 'out',
        reason: winner?.priority === rule.priority ? 'RULE_CONFLICT' : 'DOMINATED',
        ...(winner === undefined ? {} : { winner }),
      });
    } else if (exceptionsOf(rule).length > 0 && force.get(rule) === 1 && conflict.get(rule) === 1) {
      states.set(rule, { state: 'out', reason: 'RULE_CONFLICT' });
    } else if (conditions.get(rule) === undefined) {
      states.set(rule, { state: 'pending', reason: 'UNDETERMINED' });
    } else if (isFired && holders.length > 0) {
      states.set(rule, {
        state: 'pending',
        reason: 'UNDETERMINED',
        holder: holders[0] as Rule,
      });
    } else if (holders.length > 0) {
      states.set(rule, {
        state: 'pending',
        reason: 'PENDING_CARRIER',
        holder: holders[0] as Rule,
      });
    } else if (b === undefined) {
      const winner = rules.find(
        (member) =>
          member !== rule &&
          member.dominanceGroup === rule.dominanceGroup &&
          member.priority >= rule.priority &&
          alive(member) === undefined,
      );
      states.set(rule, {
        state: 'pending',
        reason: 'PENDING_DOMINANT',
        ...(winner === undefined ? {} : { winner }),
      });
    } else if (exceptionsOf(rule).length > 0 && conflict.get(rule) === 1) {
      states.set(rule, { state: 'out', reason: 'RULE_CONFLICT' });
    } else if (exceptionsOf(rule).length > 0 && conflict.get(rule) === undefined) {
      states.set(rule, { state: 'pending', reason: 'UNDETERMINED' });
    } else {
      states.set(rule, { state: 'live' });
    }
  }

  return { states, force, conflict, fire, effect, fired };
}
