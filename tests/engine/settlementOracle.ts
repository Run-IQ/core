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

export interface ReferenceRule {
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
  return JSON.stringify(left) === JSON.stringify(right);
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
    if (rivals(carrier, x, rules) && before(carrier, x)) on.add(carrier);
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
              other.exceptions.some(
                (exception) => exception.kind === 'inhibit' && selects(carrier, exception, other),
              ),
          )
          .map((other) => fire.get(other)),
        ...carriers
          .filter((other) => rivals(other, carrier, rules) && before(other, carrier))
          .map((other) => fire.get(other)),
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

interface Coverage {
  ruleSets: number;
  duplicateIds: number;
  severalValues: number;
  ids: number;
  tags: number;
  outputs: number;
  models: number;
  ruleSetsSelector: number;
  dimensions: number;
  twoFields: number;
  groupWithCarrier: number;
  groupWithoutCarrier: number;
  failures: number;
  unknown: number;
  exceptionTargets: number;
}

const coverageKeys = Object.keys({
  ruleSets: 0,
  duplicateIds: 0,
  severalValues: 0,
  ids: 0,
  tags: 0,
  outputs: 0,
  models: 0,
  ruleSetsSelector: 0,
  dimensions: 0,
  twoFields: 0,
  groupWithCarrier: 0,
  groupWithoutCarrier: 0,
  failures: 0,
  unknown: 0,
  exceptionTargets: 0,
}) as (keyof Coverage)[];

function selectorFor(
  kind: 'ids' | 'tags' | 'outputs' | 'models' | 'ruleSets' | 'dimensions' | 'twoFields',
  target: ReferenceRule,
): RefSelector {
  switch (kind) {
    case 'ids':
      return { ids: [target.id] };
    case 'tags':
      return { tags: [target.tags[0] as string] };
    case 'outputs':
      return { outputs: [target.output ?? DEFAULT_OUTPUT] };
    case 'models':
      return { models: [target.model] };
    case 'ruleSets':
      return { ruleSets: [target.ruleSet], tags: [target.tags[0] as string] };
    case 'dimensions':
      return { dimensions: { region: target.dimensions.region as string } };
    case 'twoFields':
      return { tags: [target.tags[0] as string], models: [target.model] };
  }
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

function buildCase(
  index: number,
  counts: Coverage,
): {
  references: ReferenceRule[];
  failures: Set<ReferenceRule>;
} {
  const twoRuleSets = index % 2 === 0;
  const carrierSet = index % 8 === 0 ? 'p' : twoRuleSets ? 'p' : LOCAL_RULE_SET;
  const secondSet = carrierSet === 'p' ? 'q' : 'p';
  const target: ReferenceRule = {
    id: 'shared',
    version: 1,
    ruleSet: carrierSet,
    priority: 1,
    output: 'x',
    tags: ['common', index % 2 === 0 ? 'even' : 'odd'],
    dimensions: { region: 'eu' },
    model: index % 2 === 0 ? 'm' : 'n',
    cond: index % 4 === 0 ? 'u' : true,
    exceptions: [],
  };
  const duplicate: ReferenceRule = {
    ...target,
    ruleSet: secondSet,
    output: 'y',
    tags: ['duplicate'],
    dimensions: { region: 'us' },
    cond: true,
  };
  const exceptionTarget: ReferenceRule = {
    id: 'exception-target',
    version: 1,
    ruleSet: carrierSet,
    priority: 1,
    tags: ['exception-target'],
    dimensions: { region: 'eu' },
    model: EXCEPTION_MODEL,
    cond: true,
    exceptions: [{ kind: 'shortCircuit', output: 'held', value: 1 }],
  };
  const plainMember: ReferenceRule = {
    id: 'member',
    version: 1,
    ruleSet: carrierSet,
    priority: 2,
    group: index % 3 === 0 ? 'with-carrier' : 'without-carrier',
    output: 'member',
    tags: ['member'],
    dimensions: { region: 'eu' },
    model: 'm',
    cond: true,
    exceptions: [],
  };
  const selectorKind = (['ids', 'tags', 'outputs', 'models', 'ruleSets', 'dimensions'] as const)[
    index % 6
  ] as 'ids' | 'tags' | 'outputs' | 'models' | 'ruleSets' | 'dimensions';
  let selector: RefSelector = selectorFor(selectorKind, target);
  if (index % 7 === 0) selector = selectorFor('twoFields', target);
  if (index % 6 === 0) {
    selector = { ids: [exceptionTarget.id], models: [EXCEPTION_MODEL] };
  }
  if (index % 8 === 0) selector = { outputs: ['x'] };
  const carrier: ReferenceRule = {
    id: 'carrier-a',
    version: 1,
    ruleSet: carrierSet,
    priority: 3,
    ...(index % 3 === 0 ? { group: 'with-carrier' } : {}),
    tags: ['carrier'],
    dimensions: { region: 'eu' },
    model: EXCEPTION_MODEL,
    cond: true,
    exceptions: [{ kind: 'inhibit', targets: selector }],
  };
  const carrierB: ReferenceRule = {
    id: 'carrier-b',
    version: 1,
    ruleSet: carrierSet,
    priority: 2,
    tags: ['carrier-b'],
    dimensions: { region: 'eu' },
    model: EXCEPTION_MODEL,
    cond: true,
    exceptions:
      index % 4 === 0
        ? [
            { kind: 'substitute', targets: { ids: [target.id] }, params: { rate: 0 } },
            { kind: 'substitute', targets: { ids: [target.id] }, params: { rate: 1 } },
          ]
        : [{ kind: 'shortCircuit', output: 'sc', value: index % 2 }],
  };
  const packTarget: ReferenceRule = {
    id: 'pack-target',
    version: 1,
    ruleSet: 'p',
    priority: 1,
    output: 'pack-output',
    tags: ['pack-target'],
    dimensions: { region: 'eu' },
    model: 'm',
    cond: true,
    exceptions: [],
  };
  if (index % 9 === 0) {
    carrierB.exceptions = [
      {
        kind: 'inhibit',
        targets: { tags: ['pack-target'], ruleSets: ['p'] },
      },
    ];
  }
  const references = [carrier, carrierB, target, duplicate, exceptionTarget, plainMember];
  if (index % 9 === 0) references.push(packTarget);
  if (twoRuleSets) counts.ruleSets += 1;
  if (twoRuleSets) counts.duplicateIds += 1;
  if (
    carrierB.exceptions.some(
      (exception) =>
        exception.kind === 'substitute' &&
        carrierB.exceptions.some(
          (other) => other.kind === 'substitute' && other.params.rate !== exception.params.rate,
        ),
    )
  ) {
    counts.severalValues += 1;
  }
  if (selector.ids?.length) counts.ids += 1;
  if (selector.tags?.length) counts.tags += 1;
  if (selector.outputs?.length) counts.outputs += 1;
  if (selector.models?.length) counts.models += 1;
  if (selector.ruleSets?.length) counts.ruleSetsSelector += 1;
  if (selector.dimensions !== undefined) counts.dimensions += 1;
  const selectorFieldCount = [
    selector.ids,
    selector.tags,
    selector.outputs,
    selector.models,
    selector.ruleSets,
    selector.dimensions,
  ].filter(
    (field) => field !== undefined && (field instanceof Array ? field.length > 0 : true),
  ).length;
  if (selectorFieldCount > 1) counts.twoFields += 1;
  if (selector.ids?.includes(exceptionTarget.id)) counts.exceptionTargets += 1;
  if (index % 3 === 0) counts.groupWithCarrier += 1;
  else counts.groupWithoutCarrier += 1;
  if (target.cond === 'u') counts.unknown += 1;
  if (index % 3 === 0) counts.failures += 1;
  const failures = new Set<ReferenceRule>();
  if (index % 3 === 0) failures.add(target);
  return { references, failures };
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

export function runSettlementOracle(iterations: number): void {
  const counts: Coverage = {
    ruleSets: 0,
    duplicateIds: 0,
    severalValues: 0,
    ids: 0,
    tags: 0,
    outputs: 0,
    models: 0,
    ruleSetsSelector: 0,
    dimensions: 0,
    twoFields: 0,
    groupWithCarrier: 0,
    groupWithoutCarrier: 0,
    failures: 0,
    unknown: 0,
    exceptionTargets: 0,
  };
  const floors: Coverage = Object.fromEntries(
    coverageKeys.map((key) => [key, Math.max(20, Math.floor(iterations / 20))]),
  ) as unknown as Coverage;
  for (let index = 0; index < iterations; index += 1) {
    const { references, failures } = buildCase(index, counts);
    const actualRules = references.map(toRule);
    const actualFailures = new Set(
      [...failures].map((reference) => actualRules[references.indexOf(reference)] as Rule),
    );
    const expectedCycle = referenceStaticCycle(references);
    expect(staticCycle(actualRules), JSON.stringify({ references, expectedCycle })).toBe(
      expectedCycle,
    );
    if (expectedCycle) continue;
    const expected = referenceSettle(references, failures);
    const actual = settle(
      actualRules.map((rule, ruleIndex) => ({
        rule,
        c: references[ruleIndex]!.cond === 'u' ? undefined : 1,
      })),
      actualFailures,
    );
    checkResults(references, actualRules, actual, expected);
    const unknown = references.filter((reference) => reference.cond === 'u');
    for (let worldBits = 0; worldBits < 1 << unknown.length; worldBits += 1) {
      const world = references.map((reference) => {
        const unknownIndex = unknown.indexOf(reference);
        return unknownIndex < 0
          ? reference
          : {
              ...reference,
              cond: ((worldBits >> unknownIndex) & 1) === 1 ? (true as const) : ('u' as const),
            };
      });
      const worldExpected = referenceSettle(world, failures);
      const worldActual = settle(
        actualRules.map((rule, ruleIndex) => ({
          rule,
          c: world[ruleIndex]!.cond === 'u' ? undefined : 1,
        })),
        actualFailures,
      );
      checkResults(world, actualRules, worldActual, worldExpected);
    }
  }
  process.stdout.write(`settlement oracle coverage ${JSON.stringify({ counts, floors })}\n`);
  for (const key of coverageKeys) {
    expect(counts[key], `${key} coverage`).toBeGreaterThan(floors[key]);
  }
}
