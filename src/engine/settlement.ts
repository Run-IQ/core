import {
  DEFAULT_OUTPUT,
  EXCEPTION_MODEL,
  LOCAL_RULE_SET,
  canonicalize,
  matchesSelector,
} from '@run-iq/spec';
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
const identityLabel = (rule: Rule): string => `${rule.id}@${rule.version}`;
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

interface SubstitutionClaim {
  readonly carrier: Rule;
  readonly exception: Extract<RuleException, { kind: 'substitute' }>;
  readonly key: string;
  readonly value: string;
}

interface SettlementIndex {
  readonly rules: readonly Rule[];
  readonly carriers: readonly Rule[];
  readonly carrierSet: ReadonlySet<Rule>;
  readonly inhibitedBy: ReadonlyMap<Rule, readonly Rule[]>;
  readonly substitutedBy: ReadonlyMap<Rule, readonly Rule[]>;
  readonly holds: ReadonlyMap<Rule, readonly Rule[]>;
  readonly inhibitedBefore: ReadonlyMap<Rule, readonly Rule[]>;
  readonly conflictBy: ReadonlyMap<Rule, readonly Rule[]>;
  readonly groupMembers: ReadonlyMap<Rule, readonly Rule[]>;
  readonly dependencies: ReadonlyMap<Rule, ReadonlySet<Rule>>;
}

type RuleMap = Map<Rule, Rule[]>;

function addToMap<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const values = map.get(key);
  if (values === undefined) map.set(key, [value]);
  else values.push(value);
}

function addUnique<K, V>(map: Map<K, Set<V>>, key: K, value: V): void {
  const values = map.get(key);
  if (values === undefined) map.set(key, new Set([value]));
  else values.add(value);
}

function indexOfRules(rules: readonly Rule[]): {
  readonly byId: ReadonlyMap<string, readonly Rule[]>;
  readonly byTag: ReadonlyMap<string, readonly Rule[]>;
  readonly byOutput: ReadonlyMap<string, readonly Rule[]>;
  readonly byModel: ReadonlyMap<string, readonly Rule[]>;
  readonly byRuleSet: ReadonlyMap<string, readonly Rule[]>;
  readonly byDimension: ReadonlyMap<string, readonly Rule[]>;
} {
  const byId = new Map<string, Rule[]>();
  const byTag = new Map<string, Rule[]>();
  const byOutput = new Map<string, Rule[]>();
  const byModel = new Map<string, Rule[]>();
  const byRuleSet = new Map<string, Rule[]>();
  const byDimension = new Map<string, Rule[]>();
  for (const rule of rules) {
    addToMap(byId, rule.id, rule);
    addToMap(byModel, rule.model, rule);
    addToMap(byRuleSet, rule.ruleSet ?? LOCAL_RULE_SET, rule);
    addToMap(byOutput, rule.output ?? DEFAULT_OUTPUT, rule);
    for (const tag of rule.tags) addToMap(byTag, tag, rule);
    for (const [key, value] of Object.entries(rule.dimensions ?? {})) {
      addToMap(byDimension, `${key}\u0000${canonicalize(value)}`, rule);
    }
  }
  return { byId, byTag, byOutput, byModel, byRuleSet, byDimension };
}

function bucketForSelector(
  selector: RuleSelector,
  indexes: ReturnType<typeof indexOfRules>,
): readonly Rule[] | undefined {
  const buckets: Rule[][] = [];
  const add = (
    values: readonly string[] | undefined,
    index: ReadonlyMap<string, readonly Rule[]>,
  ): void => {
    if (values === undefined || values.length === 0) return;
    if (values.some((value) => value.includes(':'))) return;
    const bucket = new Set<Rule>();
    for (const value of values) for (const rule of index.get(value) ?? []) bucket.add(rule);
    buckets.push([...bucket]);
  };
  add(selector.ids, indexes.byId);
  add(selector.models, indexes.byModel);
  add(selector.tags, indexes.byTag);
  add(selector.outputs, indexes.byOutput);
  add(selector.ruleSets, indexes.byRuleSet);
  if (selector.dimensions !== undefined) {
    for (const [key, value] of Object.entries(selector.dimensions)) {
      buckets.push([...(indexes.byDimension.get(`${key}\u0000${canonicalize(value)}`) ?? [])]);
    }
  }
  if (buckets.length === 0) return undefined;
  return buckets.reduce((smallest, bucket) =>
    bucket.length < smallest.length ? bucket : smallest,
  );
}

function selectedTargets(
  carrier: Rule,
  exception: Extract<RuleException, { kind: 'inhibit' | 'substitute' }>,
  rules: readonly Rule[],
  indexes: ReturnType<typeof indexOfRules>,
): Rule[] {
  const candidates = bucketForSelector(exception.targets, indexes) ?? rules;
  return candidates.filter(
    (target) =>
      target !== carrier &&
      !(exception.kind === 'substitute' && target.model === EXCEPTION_MODEL) &&
      matchesRuleSelector(target, exception.targets, carrier),
  );
}

function buildIndex(rules: readonly Rule[]): SettlementIndex {
  const ordered = [...rules].sort(compareByPriorityThenIdentity);
  const carriers = ordered.filter((rule) => exceptionsOf(rule).length > 0);
  const indexes = indexOfRules(ordered);
  const inhibitedBy: RuleMap = new Map();
  const substitutedBy: RuleMap = new Map();
  const inhibitedTargets: RuleMap = new Map();
  const subClaims = new Map<Rule, SubstitutionClaim[]>();
  const shortCircuits = new Map<string, Rule[]>();

  for (const carrier of carriers) {
    for (const exception of exceptionsOf(carrier)) {
      if (exception.kind === 'shortCircuit') {
        addToMap(shortCircuits, exception.output, carrier);
        continue;
      }
      for (const target of selectedTargets(carrier, exception, ordered, indexes)) {
        if (exception.kind === 'inhibit') {
          addToMap(inhibitedTargets, carrier, target);
          addToMap(inhibitedBy, target, carrier);
        } else {
          addToMap(substitutedBy, target, carrier);
          for (const [key, value] of Object.entries(exception.params)) {
            addToMap(subClaims, target, {
              carrier,
              exception,
              key,
              value: canonicalize(value),
            });
          }
        }
      }
    }
  }

  const rivalSets = new Map<Rule, Set<Rule>>();
  const addRival = (a: Rule, b: Rule): void => {
    if (a.priority !== b.priority || a === b) return;
    addUnique(rivalSets, a, b);
    addUnique(rivalSets, b, a);
  };
  for (const claimants of shortCircuits.values()) {
    for (let left = 0; left < claimants.length; left += 1) {
      for (let right = left + 1; right < claimants.length; right += 1) {
        addRival(claimants[left] as Rule, claimants[right] as Rule);
      }
    }
  }
  for (const claims of subClaims.values()) {
    for (let left = 0; left < claims.length; left += 1) {
      for (let right = left + 1; right < claims.length; right += 1) {
        const a = claims[left] as SubstitutionClaim;
        const b = claims[right] as SubstitutionClaim;
        if (a.key === b.key && a.value !== b.value && a.carrier !== b.carrier) {
          addRival(a.carrier, b.carrier);
        }
      }
    }
  }

  const inhibitedBefore = new Map<Rule, Rule[]>();
  const conflictBy = new Map<Rule, Rule[]>();
  const holds = new Map<Rule, Rule[]>();
  const groupMembers = new Map<Rule, Rule[]>();
  const dependencies = new Map<Rule, Set<Rule>>();
  const carrierSet = new Set(carriers);
  const groups = new Map<string, Rule[]>();
  for (const rule of ordered) {
    if (rule.dominanceGroup !== undefined) addToMap(groups, rule.dominanceGroup, rule);
  }

  for (const rule of ordered) {
    const inhibitors = inhibitedBy.get(rule) ?? [];
    inhibitedBefore.set(
      rule,
      inhibitors.filter((carrier) => before(carrier, rule)),
    );
    holds.set(
      rule,
      [...new Set([...inhibitors, ...(substitutedBy.get(rule) ?? [])])].sort(
        compareByPriorityThenIdentity,
      ),
    );
  }

  for (const carrier of carriers) {
    const rivals = [...(rivalSets.get(carrier) ?? [])]
      .filter((other) => before(other, carrier))
      .sort(compareByPriorityThenIdentity);
    const conflicts = [
      ...(inhibitedTargets.get(carrier) ?? []).filter(
        (target) => carrierSet.has(target) && before(target, carrier),
      ),
      ...rivals,
    ];
    conflictBy.set(carrier, [...new Set(conflicts)].sort(compareByPriorityThenIdentity));
  }

  for (const rule of ordered) {
    const members =
      rule.dominanceGroup === undefined
        ? []
        : (groups.get(rule.dominanceGroup) ?? []).filter(
            (member) =>
              member !== rule &&
              member.dominanceGroup === rule.dominanceGroup &&
              member.priority >= rule.priority,
          );
    groupMembers.set(rule, members);
  }

  for (const carrier of carriers) {
    const reads = new Set<Rule>();
    for (const other of inhibitedBy.get(carrier) ?? [])
      if (before(other, carrier)) reads.add(other);
    for (const other of inhibitedTargets.get(carrier) ?? []) {
      if (carrierSet.has(other) && before(other, carrier)) reads.add(other);
    }
    for (const other of rivalSets.get(carrier) ?? []) {
      if (before(other, carrier)) reads.add(other);
    }
    for (const member of groupMembers.get(carrier) ?? []) {
      if (carrierSet.has(member)) reads.add(member);
      for (const inhibitor of inhibitedBy.get(member) ?? []) {
        if (inhibitor !== member) reads.add(inhibitor);
      }
    }
    dependencies.set(carrier, reads);
  }

  return {
    rules: ordered,
    carriers,
    carrierSet,
    inhibitedBy,
    substitutedBy,
    holds,
    inhibitedBefore,
    conflictBy,
    groupMembers,
    dependencies,
  };
}

/** Returns the labels in the cyclic strongly connected components of the F1 dependency graph. */
export function findStratificationCycle(rules: readonly Rule[]): readonly Rule[] | undefined {
  const graph = buildIndex(rules).dependencies;
  const nodes = [...graph.keys()];
  const reverse = new Map<Rule, Rule[]>();
  for (const node of nodes) {
    for (const dependency of graph.get(node) ?? []) addToMap(reverse, dependency, node);
  }

  const visited = new Set<Rule>();
  const order: Rule[] = [];
  for (const start of nodes) {
    if (visited.has(start)) continue;
    const stack: Array<{ rule: Rule; exit: boolean }> = [{ rule: start, exit: false }];
    while (stack.length > 0) {
      const frame = stack.pop() as { rule: Rule; exit: boolean };
      if (frame.exit) {
        order.push(frame.rule);
        continue;
      }
      if (visited.has(frame.rule)) continue;
      visited.add(frame.rule);
      stack.push({ rule: frame.rule, exit: true });
      for (const dependency of graph.get(frame.rule) ?? []) {
        if (!visited.has(dependency)) stack.push({ rule: dependency, exit: false });
      }
    }
  }

  const assigned = new Set<Rule>();
  const cyclic = new Set<Rule>();
  for (let index = order.length - 1; index >= 0; index -= 1) {
    const start = order[index] as Rule;
    if (assigned.has(start)) continue;
    const component: Rule[] = [];
    const stack = [start];
    assigned.add(start);
    while (stack.length > 0) {
      const rule = stack.pop() as Rule;
      component.push(rule);
      for (const user of reverse.get(rule) ?? []) {
        if (!assigned.has(user)) {
          assigned.add(user);
          stack.push(user);
        }
      }
    }
    const first = component[0];
    if (
      first !== undefined &&
      (component.length > 1 || (graph.get(first) ?? new Set()).has(first))
    ) {
      for (const rule of component) cyclic.add(rule);
    }
  }
  if (cyclic.size === 0) return undefined;
  return [...cyclic].sort((a, b) => {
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
  const index = buildIndex(inputs.map((input) => input.rule));
  const conditions = new Map(inputs.map((input) => [input.rule, cOf(input)]));
  const force = new Map<Rule, SettlementTruth>();
  const conflict = new Map<Rule, SettlementTruth>();
  const fire = new Map<Rule, SettlementTruth>();
  const effect = new Map<Rule, SettlementTruth>();
  const reverse = new Map<Rule, Rule[]>();
  for (const [rule, reads] of index.dependencies) {
    for (const read of reads) addToMap(reverse, read, rule);
  }

  const queue = [...index.carriers];
  const queued = new Set(index.carriers);
  const enqueueUsers = (rule: Rule): void => {
    for (const user of reverse.get(rule) ?? []) {
      if (!queued.has(user)) {
        queued.add(user);
        queue.push(user);
      }
    }
  };
  const setOnce = (
    map: Map<Rule, SettlementTruth>,
    rule: Rule,
    value: SettlementTruth,
  ): boolean => {
    if (value === undefined || map.has(rule)) return false;
    map.set(rule, value);
    return true;
  };
  const eff = (carrier: Rule): SettlementTruth =>
    force.get(carrier) === undefined ? undefined : fire.get(carrier);
  const inhibited = (rule: Rule): SettlementTruth =>
    or(
      (index.inhibitedBy.get(rule) ?? [])
        .filter((carrier) => !(index.carrierSet.has(rule) && before(rule, carrier)))
        .map(eff),
    );
  const alive = (rule: Rule): SettlementTruth => {
    const ruleConflict = conflict.get(rule);
    if (index.carrierSet.has(rule) && ruleConflict === 1 && force.get(rule) === undefined) {
      return undefined;
    }
    const value = and([
      conditions.get(rule),
      not(inhibited(rule)),
      not(ruleConflict ?? (index.carrierSet.has(rule) ? undefined : 0)),
    ]);
    return value === 1 && failures.has(rule) ? undefined : value;
  };
  const beaten = (rule: Rule): SettlementTruth => {
    if (rule.dominanceGroup === undefined) return 0;
    return or(
      (index.groupMembers.get(rule) ?? []).map((member) => {
        const aliveMember = alive(member);
        if (member.priority > rule.priority) return aliveMember;
        if (aliveMember === 1 && !before(member, rule)) return 0;
        return aliveMember === 1 && conditions.get(rule) === undefined ? undefined : aliveMember;
      }),
    );
  };

  let head = 0;
  while (head < queue.length) {
    const rule = queue[head] as Rule;
    head += 1;
    queued.delete(rule);
    let changed = false;
    changed =
      setOnce(
        force,
        rule,
        and([
          conditions.get(rule),
          not(or((index.inhibitedBefore.get(rule) ?? []).map(eff))),
          not(beaten(rule)),
        ]),
      ) || changed;
    changed =
      setOnce(
        conflict,
        rule,
        or((index.conflictBy.get(rule) ?? []).map((other) => fire.get(other))),
      ) || changed;
    changed = setOnce(fire, rule, and([force.get(rule), not(conflict.get(rule))])) || changed;
    if (force.has(rule)) {
      const nextEffect = fire.get(rule);
      if (!effect.has(rule) && nextEffect !== undefined) {
        effect.set(rule, nextEffect);
        changed = true;
      }
    }
    if (changed) enqueueUsers(rule);
  }

  const states = new Map<Rule, SettlementRuleState>();
  const fired = index.carriers.filter((carrier) => fire.get(carrier) === 1);
  for (const rule of index.rules) {
    const isFired = fire.get(rule) === 1;
    const holders = (index.holds.get(rule) ?? []).filter(
      (carrier) => fire.get(carrier) !== 1 && eff(carrier) === undefined,
    );
    const b = beaten(rule);
    const h = inhibited(rule);
    if (h === 1 && !isFired) {
      const winner = (index.inhibitedBy.get(rule) ?? []).find((carrier) => fire.get(carrier) === 1);
      states.set(rule, {
        state: 'out',
        reason: 'INHIBITED',
        ...(winner === undefined ? {} : { winner }),
      });
    } else if (b === 1) {
      const winner = (index.groupMembers.get(rule) ?? []).find((member) => alive(member) === 1);
      states.set(rule, {
        state: 'out',
        reason: winner?.priority === rule.priority ? 'RULE_CONFLICT' : 'DOMINATED',
        ...(winner === undefined ? {} : { winner }),
      });
    } else if (index.carrierSet.has(rule) && force.get(rule) === 1 && conflict.get(rule) === 1) {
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
      const winner = (index.groupMembers.get(rule) ?? []).find(
        (member) => alive(member) === undefined,
      );
      states.set(rule, {
        state: 'pending',
        reason: 'PENDING_DOMINANT',
        ...(winner === undefined ? {} : { winner }),
      });
    } else if (index.carrierSet.has(rule) && conflict.get(rule) === 1) {
      states.set(rule, { state: 'out', reason: 'RULE_CONFLICT' });
    } else if (index.carrierSet.has(rule) && conflict.get(rule) === undefined) {
      states.set(rule, { state: 'pending', reason: 'UNDETERMINED' });
    } else {
      states.set(rule, { state: 'live' });
    }
  }

  return { states, force, conflict, fire, effect, fired };
}
