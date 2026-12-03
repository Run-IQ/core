import {
  DEFAULT_OUTPUT,
  EXCEPTION_MODEL,
  LOCAL_RULE_SET,
  canonicalize,
  matchesSelector,
  qualifyName,
} from '@run-iq/spec';
import type { RuleException, RuleSelector } from '@run-iq/spec';
import type { DimensionSpec } from '@run-iq/spec';
import type { Rule } from '../types/rule.js';
import { exceptionsOf, groupOf } from '../utils/values.js';
import { compareByPriorityThenIdentity } from './resolveTie.js';

export type SettlementTruth = 1 | 0 | undefined;

export interface SettlementInput {
  readonly rule: Rule;
  readonly c: SettlementTruth;
}

export interface SettlementMetrics {
  steps: number;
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
  readonly steps: number;
}

const before = (a: Rule, b: Rule): boolean => compareByPriorityThenIdentity(a, b) < 0;
const identityLabel = (rule: Rule): string => `${rule.id}@${rule.version}`;

const truthOr = (values: readonly SettlementTruth[]): SettlementTruth =>
  values.some((value) => value === 1)
    ? 1
    : values.some((value) => value === undefined)
      ? undefined
      : 0;

const truthNot = (value: SettlementTruth): SettlementTruth =>
  value === undefined ? undefined : ((1 - value) as SettlementTruth);

const truthAnd = (values: readonly SettlementTruth[]): SettlementTruth =>
  truthNot(truthOr(values.map(truthNot)));

function qualified(ruleSet: string, name: string): string {
  return name.includes(':') ? name : qualifyName(ruleSet, name);
}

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

interface TruthNode {
  readonly owner?: Rule;
  readonly constant: boolean;
  dependencies: readonly TruthNode[];
  readonly users: Set<TruthNode>;
  value: SettlementTruth;
  evaluate: () => SettlementTruth;
}

interface RuleNodes {
  readonly condition: TruthNode;
  readonly alive: TruthNode;
  inhibited: TruthNode;
  readonly inhibitedBefore: TruthNode;
  beaten: TruthNode;
  conflict?: TruthNode;
  force?: TruthNode;
  fire?: TruthNode;
  effect?: TruthNode;
}

interface GroupLevel {
  readonly priority: number;
  readonly members: readonly Rule[];
}

interface GroupInfo {
  readonly levels: readonly GroupLevel[];
  readonly beaten: ReadonlyMap<Rule, TruthNode>;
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
  readonly groups: ReadonlyMap<string, GroupInfo>;
  readonly nodes: readonly TruthNode[];
  readonly ruleNodes: ReadonlyMap<Rule, RuleNodes>;
}

type RuleMap = Map<Rule, Rule[]>;

function addToMap<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const values = map.get(key);
  if (values === undefined) map.set(key, [value]);
  else values.push(value);
}

function createNodeFactory(): {
  readonly nodes: TruthNode[];
  create(owner?: Rule): TruthNode;
  constant(value: SettlementTruth): TruthNode;
  configure(
    node: TruthNode,
    dependencies: readonly TruthNode[],
    evaluate: () => SettlementTruth,
  ): void;
} {
  const nodes: TruthNode[] = [];
  const create = (owner?: Rule): TruthNode => {
    const node: TruthNode = {
      ...(owner === undefined ? {} : { owner }),
      constant: false,
      dependencies: [],
      users: new Set(),
      value: undefined,
      evaluate: () => undefined,
    };
    nodes.push(node);
    return node;
  };
  const constant = (value: SettlementTruth): TruthNode => {
    const node: TruthNode = {
      constant: true,
      dependencies: [],
      users: new Set(),
      value,
      evaluate: () => value,
    };
    nodes.push(node);
    return node;
  };
  const configure = (
    node: TruthNode,
    dependencies: readonly TruthNode[],
    evaluate: () => SettlementTruth,
  ): void => {
    node.dependencies = dependencies;
    node.evaluate = evaluate;
    for (const dependency of dependencies) dependency.users.add(node);
  };
  return { nodes, create, constant, configure };
}

function orNode(
  factory: ReturnType<typeof createNodeFactory>,
  sources: readonly TruthNode[],
  zero: TruthNode,
): TruthNode {
  const nonZero = sources.filter((source) => source !== zero);
  if (nonZero.length === 0) return zero;
  if (nonZero.length === 1) return nonZero[0] as TruthNode;
  const node = factory.create();
  factory.configure(node, nonZero, () => truthOr(nonZero.map((source) => source.value)));
  return node;
}

type SelectorField = 'id' | 'tag' | 'output' | 'model' | 'ruleSet' | 'dimension';

/** The rules by what a selector names. A field is indexed when a selector first asks for it. */
class RuleIndex {
  private readonly fields = new Map<SelectorField, ReadonlyMap<string, readonly Rule[]>>();

  constructor(
    private readonly rules: readonly Rule[],
    private readonly metrics: SettlementMetrics,
  ) {}

  by(field: SelectorField): ReadonlyMap<string, readonly Rule[]> {
    const known = this.fields.get(field);
    if (known !== undefined) return known;
    const built = new Map<string, Rule[]>();
    for (const rule of this.rules) {
      for (const key of keysOf(rule, field)) {
        this.metrics.steps += 1;
        addToMap(built, key, rule);
      }
    }
    this.fields.set(field, built);
    return built;
  }
}

function keysOf(rule: Rule, field: SelectorField): readonly string[] {
  const ruleSet = rule.ruleSet ?? LOCAL_RULE_SET;
  switch (field) {
    case 'id':
      return [qualified(ruleSet, rule.id)];
    case 'tag':
      return rule.tags;
    case 'output':
      return [qualified(ruleSet, rule.output ?? DEFAULT_OUTPUT)];
    case 'model':
      return [rule.model];
    case 'ruleSet':
      return [ruleSet];
    case 'dimension':
      return Object.entries(rule.dimensions ?? {}).map(([key, value]) => dimensionKey(key, value));
  }
}

/** One key for every spelling of one value: order, repeats and written defaults do not count. */
function dimensionKey(key: string, value: DimensionSpec): string {
  const spec = typeof value === 'string' ? { anyOf: [value] } : value;
  const set = (values: readonly string[] | undefined): string[] => [...new Set(values)].sort();
  return canonicalize([
    key,
    spec.ref ?? '',
    set(spec.anyOf),
    set(spec.except),
    spec.match ?? 'any',
  ]);
}

function bucketForSelector(
  selector: RuleSelector,
  carrier: Rule,
  indexes: RuleIndex,
  metrics: SettlementMetrics,
): readonly Rule[] {
  const buckets: Rule[][] = [];
  const own = carrier.ruleSet ?? LOCAL_RULE_SET;
  const add = (
    values: readonly string[] | undefined,
    field: SelectorField,
    qualifyNames = false,
  ): void => {
    if (values === undefined || values.length === 0) return;
    const bucket = new Set<Rule>();
    for (const value of values) {
      const key = qualifyNames ? qualified(own, value) : value;
      for (const rule of indexes.by(field).get(key) ?? []) {
        metrics.steps += 1;
        bucket.add(rule);
      }
    }
    buckets.push([...bucket]);
  };
  add(selector.ids, 'id', true);
  add(selector.tags, 'tag');
  add(selector.outputs, 'output', true);
  add(selector.models, 'model');
  add(selector.ruleSets, 'ruleSet');
  if (selector.dimensions !== undefined) {
    for (const [key, value] of Object.entries(selector.dimensions)) {
      buckets.push([...(indexes.by('dimension').get(dimensionKey(key, value)) ?? [])]);
    }
  }
  // a selector that names nothing selects nothing
  if (buckets.length === 0) return [];
  return buckets.reduce((smallest, bucket) =>
    bucket.length < smallest.length ? bucket : smallest,
  );
}

function selectedTargets(
  carrier: Rule,
  exception: Extract<RuleException, { kind: 'inhibit' | 'substitute' }>,
  indexes: RuleIndex,
  metrics: SettlementMetrics,
): Rule[] {
  const candidates = bucketForSelector(exception.targets, carrier, indexes, metrics);
  return candidates.filter((target) => {
    metrics.steps += 1;
    return (
      target !== carrier &&
      !(exception.kind === 'substitute' && target.model === EXCEPTION_MODEL) &&
      matchesRuleSelector(target, exception.targets, carrier)
    );
  });
}

/** The carriers, and the members of the groups that hold one: no other rule can be in a loop. */
function rulesOfLoops(rules: readonly Rule[]): readonly Rule[] {
  const groups = new Set<string>();
  for (const rule of rules) {
    const group = groupOf(rule);
    if (group !== undefined && exceptionsOf(rule).length > 0) groups.add(group);
  }
  return rules.filter((rule) => {
    const group = groupOf(rule);
    return exceptionsOf(rule).length > 0 || (group !== undefined && groups.has(group));
  });
}

function buildIndex(
  rules: readonly Rule[],
  conditions: ReadonlyMap<Rule, SettlementTruth> = new Map(),
  failures: ReadonlySet<Rule> = new Set(),
  metrics: SettlementMetrics = { steps: 0 },
  loopsOnly = false,
): SettlementIndex {
  const factory = createNodeFactory();
  const zero = factory.constant(0);
  const ordered = [...(loopsOnly ? rulesOfLoops(rules) : rules)].sort(
    compareByPriorityThenIdentity,
  );
  const carriers = ordered.filter((rule) => exceptionsOf(rule).length > 0);
  const carrierSet = new Set(carriers);
  const indexes = new RuleIndex(rules, metrics);
  const inhibitedBy: RuleMap = new Map();
  const substitutedBy: RuleMap = new Map();
  const inhibitedTargets: RuleMap = new Map();
  const subClaims = new Map<Rule, SubstitutionClaim[]>();
  const shortCircuits = new Map<string, Rule[]>();
  const ruleNodes = new Map<Rule, RuleNodes>();
  const conflictReads = new Map<Rule, TruthNode[]>();

  const effectOf = (rule: Rule): TruthNode =>
    (ruleNodes.get(rule) as RuleNodes).effect as TruthNode;
  const fireOf = (rule: Rule): TruthNode => (ruleNodes.get(rule) as RuleNodes).fire as TruthNode;
  const conditionOf = (rule: Rule): TruthNode =>
    // the loop check leaves plain rules out: their condition is then not known
    ruleNodes.get(rule)?.condition ?? factory.constant(conditions.get(rule));

  const andNode = (left: TruthNode, right: TruthNode): TruthNode => {
    if (left === zero || right === zero) return zero;
    const node = factory.create();
    factory.configure(node, [left, right], () => truthAnd([left.value, right.value]));
    return node;
  };

  for (const rule of ordered) {
    const condition = factory.constant(conditions.get(rule));
    const nodes: RuleNodes = {
      condition,
      alive: factory.create(rule),
      inhibited: zero,
      inhibitedBefore: carrierSet.has(rule) ? factory.create(rule) : zero,
      beaten: zero,
    };
    if (carrierSet.has(rule)) {
      nodes.conflict = factory.create(rule);
      nodes.force = factory.create(rule);
      nodes.fire = factory.create(rule);
      nodes.effect = factory.create(rule);
    }
    ruleNodes.set(rule, nodes);
  }

  for (const carrier of carriers) {
    for (const exception of exceptionsOf(carrier)) {
      if (exception.kind === 'shortCircuit') {
        addToMap(
          shortCircuits,
          qualified(carrier.ruleSet ?? LOCAL_RULE_SET, exception.output),
          carrier,
        );
        continue;
      }
      for (const target of selectedTargets(carrier, exception, indexes, metrics)) {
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

  const linkSubstitutionRivals = (
    entries: readonly { carrier: Rule; classKey: string | Rule }[],
    contested: TruthNode,
  ): void => {
    metrics.steps += 1;
    if (entries.length < 2) return;
    const middle = Math.floor(entries.length / 2);
    const left = entries.slice(0, middle);
    const right = entries.slice(middle);
    const leftByClass = new Map<string | Rule, TruthNode[]>();
    for (const entry of left) {
      metrics.steps += 1;
      addToMap(leftByClass, entry.classKey, fireOf(entry.carrier));
    }
    const classes = [...leftByClass.keys()];
    const classNodes = classes.map((classKey) => {
      metrics.steps += 1;
      return { classKey, node: orNode(factory, leftByClass.get(classKey) as TruthNode[], zero) };
    });
    const beforeClass: TruthNode[] = [];
    let prefix = zero;
    for (const entry of classNodes) {
      beforeClass.push(prefix);
      prefix = orNode(factory, [prefix, entry.node], zero);
      metrics.steps += 1;
    }
    const afterClass: TruthNode[] = new Array(classNodes.length).fill(zero);
    let suffix = zero;
    for (let index = classNodes.length - 1; index >= 0; index -= 1) {
      afterClass[index] = suffix;
      suffix = orNode(factory, [classNodes[index]!.node, suffix], zero);
      metrics.steps += 1;
    }
    const rivalSources = new Map<string | Rule, TruthNode>();
    for (let index = 0; index < classNodes.length; index += 1) {
      rivalSources.set(
        classNodes[index]!.classKey,
        orNode(factory, [beforeClass[index] as TruthNode, afterClass[index] as TruthNode], zero),
      );
      metrics.steps += 1;
    }
    for (const entry of right) {
      const source = rivalSources.get(entry.classKey) ?? prefix;
      if (source !== zero) {
        addToMap(conflictReads, entry.carrier, andNode(source, contested));
        metrics.steps += 1;
      }
    }
    linkSubstitutionRivals(left, contested);
    linkSubstitutionRivals(right, contested);
  };

  for (const [target, claims] of subClaims) {
    const byKey = new Map<string, SubstitutionClaim[]>();
    for (const claim of claims) addToMap(byKey, claim.key, claim);
    for (const claimsForKey of byKey.values()) {
      const byPriority = new Map<number, Map<Rule, Set<string>>>();
      for (const claim of claimsForKey) {
        let claimants = byPriority.get(claim.carrier.priority);
        if (claimants === undefined) {
          claimants = new Map();
          byPriority.set(claim.carrier.priority, claimants);
        }
        let values = claimants.get(claim.carrier);
        if (values === undefined) {
          values = new Set();
          claimants.set(claim.carrier, values);
        }
        values.add(claim.value);
        metrics.steps += 1;
      }
      for (const claimants of byPriority.values()) {
        const entries = [...claimants.entries()]
          .sort(([left], [right]) => compareByPriorityThenIdentity(left, right))
          .map(([carrier, values]) => ({
            carrier,
            // a carrier with several values is a class of its own, never a label two rules may share
            classKey: values.size === 1 ? ([...values][0] as string) : carrier,
          }));
        if (entries.length >= 2) {
          const priority = entries[0]!.carrier.priority;
          const targetCondition = conditionOf(target);
          const higherInhibitors = (inhibitedBy.get(target) ?? []).filter(
            (carrier) => carrier.priority > priority,
          );
          const contested = factory.create();
          const dependencies = [targetCondition, ...higherInhibitors.map(effectOf)];
          factory.configure(contested, dependencies, () =>
            truthAnd([
              targetCondition.value === 1 && failures.has(target)
                ? undefined
                : targetCondition.value,
              truthNot(truthOr(higherInhibitors.map((carrier) => effectOf(carrier).value))),
            ]),
          );
          linkSubstitutionRivals(entries, contested);
        }
      }
    }
  }

  for (const claimants of shortCircuits.values()) {
    const byPriority = new Map<number, Rule[]>();
    for (const claimant of new Set(claimants)) addToMap(byPriority, claimant.priority, claimant);
    for (const samePriority of byPriority.values()) {
      let prefix = zero;
      for (const claimant of samePriority) {
        if (prefix !== zero) addToMap(conflictReads, claimant, prefix);
        prefix = orNode(factory, [prefix, fireOf(claimant)], zero);
      }
    }
  }

  const holds = new Map<Rule, Rule[]>();
  for (const rule of ordered) {
    const inhibitors = inhibitedBy.get(rule) ?? [];
    holds.set(
      rule,
      [...new Set([...inhibitors, ...(substitutedBy.get(rule) ?? [])])].sort(
        compareByPriorityThenIdentity,
      ),
    );
  }

  for (const carrier of carriers) {
    for (const target of inhibitedTargets.get(carrier) ?? []) {
      if (carrierSet.has(target) && before(target, carrier)) {
        addToMap(conflictReads, carrier, fireOf(target));
      }
    }
  }

  const groups = new Map<string, Rule[]>();
  for (const rule of ordered) {
    const group = groupOf(rule);
    if (group !== undefined) addToMap(groups, group, rule);
  }
  const groupInfos = new Map<string, GroupInfo>();
  for (const [name, members] of groups) {
    const levels: Array<{ priority: number; members: Rule[] }> = [];
    for (const member of members) {
      let level = levels[levels.length - 1];
      if (level === undefined || level.priority !== member.priority) {
        level = { priority: member.priority, members: [] };
        levels.push(level);
      }
      level.members.push(member);
    }
    let higher = zero;
    const beaten = new Map<Rule, TruthNode>();
    const groupLevels: GroupLevel[] = [];
    for (const level of levels) {
      let prefix = zero;
      const prefixes: TruthNode[] = [];
      const laterValues: TruthNode[] = [];
      for (const member of level.members) {
        const alive = (ruleNodes.get(member) as RuleNodes).alive;
        prefix = level.members.length === 1 ? alive : orNode(factory, [prefix, alive], zero);
        prefixes.push(prefix);
        if (level.members.length > 1) {
          const later = factory.create();
          factory.configure(later, [alive], () => (alive.value === 1 ? 0 : alive.value));
          laterValues.push(later);
        }
      }
      const levelHigher = higher;
      let suffix = zero;
      const after: TruthNode[] = new Array(level.members.length).fill(zero);
      if (level.members.length > 1) {
        for (let index = level.members.length - 1; index >= 0; index -= 1) {
          after[index] = suffix;
          suffix = orNode(factory, [laterValues[index] as TruthNode, suffix], zero);
        }
      }
      for (let index = 0; index < level.members.length; index += 1) {
        const member = level.members[index] as Rule;
        const prior = index === 0 ? zero : (prefixes[index - 1] as TruthNode);
        const tiePrior =
          index === 0
            ? zero
            : (() => {
                const node = factory.create();
                const condition = (ruleNodes.get(member) as RuleNodes).condition;
                factory.configure(node, [prior, condition], () =>
                  prior.value === 1 && condition.value === undefined ? undefined : prior.value,
                );
                return node;
              })();
        beaten.set(
          member,
          orNode(factory, [levelHigher, tiePrior, after[index] as TruthNode], zero),
        );
      }
      groupLevels.push({
        priority: level.priority,
        members: level.members,
      });
      higher = orNode(factory, [higher, prefix], zero);
    }
    groupInfos.set(name, { levels: groupLevels, beaten });
  }
  for (const group of groupInfos.values()) {
    for (const level of group.levels) {
      for (const rule of level.members) {
        (ruleNodes.get(rule) as RuleNodes).beaten = group.beaten.get(rule) as TruthNode;
      }
    }
  }
  for (const rule of ordered) {
    const nodes = ruleNodes.get(rule) as RuleNodes;
    const inhibitors = inhibitedBy.get(rule) ?? [];
    const allInhibitors = inhibitors.filter(
      (carrier) => !(carrierSet.has(rule) && before(rule, carrier)),
    );
    const beforeInhibitors = inhibitors.filter((carrier) => before(carrier, rule));
    if (allInhibitors.length > 0) {
      nodes.inhibited = factory.create(rule);
      factory.configure(nodes.inhibited, allInhibitors.map(effectOf), () =>
        truthOr(allInhibitors.map((carrier) => effectOf(carrier).value)),
      );
    }
    if (carrierSet.has(rule)) {
      factory.configure(nodes.inhibitedBefore, beforeInhibitors.map(effectOf), () =>
        truthOr(beforeInhibitors.map((carrier) => effectOf(carrier).value)),
      );
    }
    const carrier = carrierSet.has(rule);
    if (carrier) {
      const conflictSources = conflictReads.get(rule) ?? [];
      const conflictNode = nodes.conflict as TruthNode;
      factory.configure(conflictNode, conflictSources, () =>
        truthOr(conflictSources.map((source) => source.value)),
      );
    }
    const aliveDependencies = [
      nodes.condition,
      nodes.inhibited,
      ...(carrier ? [nodes.conflict as TruthNode, nodes.force as TruthNode] : []),
    ];
    factory.configure(nodes.alive, aliveDependencies, () => {
      if (
        carrier &&
        (nodes.conflict as TruthNode).value === 1 &&
        (nodes.force as TruthNode).value === undefined
      ) {
        return undefined;
      }
      const value = truthAnd([
        nodes.condition.value,
        truthNot(nodes.inhibited.value),
        truthNot((nodes.conflict as TruthNode | undefined)?.value ?? (carrier ? undefined : 0)),
      ]);
      return value === 1 && failures.has(rule) ? undefined : value;
    });
    if (carrier) {
      const force = nodes.force as TruthNode;
      const conflict = nodes.conflict as TruthNode;
      const fire = nodes.fire as TruthNode;
      const effect = nodes.effect as TruthNode;
      factory.configure(force, [nodes.condition, nodes.inhibitedBefore, nodes.beaten], () =>
        truthAnd([
          nodes.condition.value,
          truthNot(nodes.inhibitedBefore.value),
          truthNot(nodes.beaten.value),
        ]),
      );
      factory.configure(fire, [force, conflict], () =>
        truthAnd([force.value, truthNot(conflict.value)]),
      );
      factory.configure(effect, [force, fire], () =>
        force.value === undefined ? undefined : fire.value,
      );
    }
  }

  return {
    rules: ordered,
    carriers,
    carrierSet,
    inhibitedBy,
    substitutedBy,
    holds,
    groups: groupInfos,
    nodes: factory.nodes,
    ruleNodes,
  };
}

function cycleOf(index: SettlementIndex, metrics: SettlementMetrics): readonly Rule[] | undefined {
  const nodes = index.nodes.filter((node) => !node.constant);
  const reverse = new Map<TruthNode, TruthNode[]>();
  for (const node of nodes) {
    metrics.steps += 1;
    for (const dependency of node.dependencies) {
      if (!dependency.constant) addToMap(reverse, dependency, node);
    }
  }
  const visited = new Set<TruthNode>();
  const order: TruthNode[] = [];
  for (const start of nodes) {
    if (visited.has(start)) continue;
    const stack: Array<{ node: TruthNode; exit: boolean }> = [{ node: start, exit: false }];
    while (stack.length > 0) {
      const frame = stack.pop() as { node: TruthNode; exit: boolean };
      metrics.steps += 1;
      if (frame.exit) {
        order.push(frame.node);
        continue;
      }
      if (visited.has(frame.node)) continue;
      visited.add(frame.node);
      stack.push({ node: frame.node, exit: true });
      for (const dependency of frame.node.dependencies) {
        if (!dependency.constant && !visited.has(dependency)) {
          stack.push({ node: dependency, exit: false });
        }
      }
    }
  }

  const assigned = new Set<TruthNode>();
  const cyclic = new Set<Rule>();
  for (let indexOfOrder = order.length - 1; indexOfOrder >= 0; indexOfOrder -= 1) {
    const start = order[indexOfOrder] as TruthNode;
    if (assigned.has(start)) continue;
    const component: TruthNode[] = [];
    const stack = [start];
    assigned.add(start);
    while (stack.length > 0) {
      const node = stack.pop() as TruthNode;
      metrics.steps += 1;
      component.push(node);
      for (const user of reverse.get(node) ?? []) {
        if (!assigned.has(user)) {
          assigned.add(user);
          stack.push(user);
        }
      }
    }
    const hasBackEdge =
      component.length > 1 ||
      (component[0] as TruthNode).dependencies.includes(component[0] as TruthNode);
    if (hasBackEdge) {
      for (const node of component) {
        if (node.owner !== undefined && index.carrierSet.has(node.owner)) cyclic.add(node.owner);
      }
    }
  }
  if (cyclic.size === 0) return undefined;
  return [...cyclic].sort((a, b) => {
    const left = identityLabel(a);
    const right = identityLabel(b);
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

/** Returns the labels in the cyclic strongly connected components of the F1 dependency graph. */
export function findStratificationCycle(
  rules: readonly Rule[],
  metrics: SettlementMetrics = { steps: 0 },
): readonly Rule[] | undefined {
  return cycleOf(buildIndex(rules, new Map(), new Set(), metrics, true), metrics);
}

export function staticCycle(rules: readonly Rule[]): boolean {
  return findStratificationCycle(rules) !== undefined;
}

function winnerMaps(index: SettlementIndex): {
  readonly winners: ReadonlyMap<Rule, Rule | undefined>;
  readonly pending: ReadonlyMap<Rule, Rule | undefined>;
} {
  const winners = new Map<Rule, Rule | undefined>();
  const pending = new Map<Rule, Rule | undefined>();
  for (const group of index.groups.values()) {
    let higher: Rule | undefined;
    let higherUnknown: Rule | undefined;
    for (const level of group.levels) {
      let prior: Rule | undefined;
      const unknown = level.members.filter(
        (member) => (index.ruleNodes.get(member) as RuleNodes).alive.value === undefined,
      );
      const firstUnknown = unknown[0];
      const secondUnknown = unknown[1];
      for (const member of level.members) {
        winners.set(member, higher ?? prior);
        const sameUnknown = firstUnknown === member ? secondUnknown : firstUnknown;
        pending.set(member, higherUnknown ?? sameUnknown);
        if (prior === undefined && (index.ruleNodes.get(member) as RuleNodes).alive.value === 1) {
          prior = member;
        }
      }
      if (higher === undefined) higher = prior;
      if (higherUnknown === undefined) higherUnknown = firstUnknown;
    }
  }
  return { winners, pending };
}

export function settle(
  inputs: readonly SettlementInput[],
  failures: ReadonlySet<Rule> = new Set(),
  metrics: SettlementMetrics = { steps: 0 },
): SettlementResult {
  const conditions = new Map(inputs.map((input) => [input.rule, input.c]));
  const index = buildIndex(
    inputs.map((input) => input.rule),
    conditions,
    failures,
    metrics,
  );
  const queue = index.nodes.filter((node) => !node.constant);
  const queued = new Set(queue);
  let head = 0;
  while (head < queue.length) {
    const node = queue[head] as TruthNode;
    head += 1;
    queued.delete(node);
    metrics.steps += 1;
    const next = node.evaluate();
    if (next !== undefined && node.value === undefined) {
      node.value = next;
      for (const user of node.users) {
        if (!queued.has(user)) {
          queued.add(user);
          queue.push(user);
        }
      }
    }
  }

  const { winners, pending } = winnerMaps(index);
  const states = new Map<Rule, SettlementRuleState>();
  for (const rule of index.rules) {
    const nodes = index.ruleNodes.get(rule) as RuleNodes;
    const isFired = nodes.fire?.value === 1;
    const holders = (index.holds.get(rule) ?? []).filter((carrier) => {
      const carrierNodes = index.ruleNodes.get(carrier) as RuleNodes;
      return carrierNodes.effect?.value === undefined;
    });
    const b = nodes.beaten.value;
    const h = nodes.inhibited.value;
    if (h === 1) {
      const winner = (index.inhibitedBy.get(rule) ?? []).find(
        (carrier) => (index.ruleNodes.get(carrier) as RuleNodes).fire?.value === 1,
      );
      states.set(rule, {
        state: 'out',
        reason: 'INHIBITED',
        ...(winner === undefined ? {} : { winner }),
      });
    } else if (b === 1) {
      const winner = winners.get(rule);
      states.set(rule, {
        state: 'out',
        reason: winner?.priority === rule.priority ? 'RULE_CONFLICT' : 'DOMINATED',
        ...(winner === undefined ? {} : { winner }),
      });
    } else if (
      index.carrierSet.has(rule) &&
      nodes.force?.value === 1 &&
      nodes.conflict?.value === 1
    ) {
      states.set(rule, { state: 'out', reason: 'RULE_CONFLICT' });
    } else if (nodes.condition.value === undefined) {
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
      const winner = pending.get(rule);
      states.set(rule, {
        state: 'pending',
        reason: 'PENDING_DOMINANT',
        ...(winner === undefined ? {} : { winner }),
      });
    } else if (index.carrierSet.has(rule) && nodes.conflict?.value === 1) {
      states.set(rule, { state: 'out', reason: 'RULE_CONFLICT' });
    } else if (index.carrierSet.has(rule) && nodes.conflict?.value === undefined) {
      states.set(rule, { state: 'pending', reason: 'UNDETERMINED' });
    } else {
      states.set(rule, { state: 'live' });
    }
  }

  const force = new Map<Rule, SettlementTruth>();
  const conflict = new Map<Rule, SettlementTruth>();
  const fire = new Map<Rule, SettlementTruth>();
  const effect = new Map<Rule, SettlementTruth>();
  for (const carrier of index.carriers) {
    const nodes = index.ruleNodes.get(carrier) as RuleNodes;
    force.set(carrier, nodes.force?.value);
    conflict.set(carrier, nodes.conflict?.value);
    fire.set(carrier, nodes.fire?.value);
    effect.set(carrier, nodes.effect?.value);
  }
  const fired = index.carriers.filter(
    (carrier) => (index.ruleNodes.get(carrier) as RuleNodes).fire?.value === 1,
  );
  return { states, force, conflict, fire, effect, fired, steps: metrics.steps };
}
