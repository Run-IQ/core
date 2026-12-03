import { askValidateParams, defaultCrossing } from './pluginBoundary.js';
import type { Crossing } from './pluginBoundary.js';
import {
  DEFAULT_OUTPUT,
  DEFAULT_OUTPUT_DECLARATION,
  EXCEPTION_MODEL,
  LOCAL_RULE_SET,
  canonicalize,
  qualifyName,
} from '@run-iq/spec';
import type {
  JsonValue,
  OutputDeclaration,
  ProofException,
  RuleException,
  RuleSelector,
} from '@run-iq/spec';
import type { Rule } from '../types/rule.js';
import type { SkippedRule } from '../types/result.js';
import type { Diagnostic } from '../types/diagnostic.js';
import { pendingRule } from './ruleOutcome.js';
import type { PendingRule } from './ruleOutcome.js';
import type { ParamsFault } from '../security/RuleValidator.js';
import type { ModelRegistry } from '../registry/ModelRegistry.js';
import { UnexpectedEngineError } from '../errors/UnexpectedEngineError.js';
import { ExceptionPrecedenceError } from '../errors/ExceptionPrecedenceError.js';
import { deepMerge } from '../utils/deepMerge.js';
import { compareByPriorityThenIdentity, compareRuleIdentity, resolveTie } from './resolveTie.js';
import { settle, matchesRuleSelector } from './settlement.js';
import type { SettlementResult, SettlementRuleState } from './settlement.js';
import { exceptionsOf, groupOf, isPlainObject, ruleLabel } from '../utils/values.js';
import {
  declarationKey,
  declarationOf,
  describeDeclaration,
  describeMismatch,
  outputOf,
  readOutputValue,
  refusesDeclaration,
} from './outputDeclaration.js';

/**
 * An exception as core records it before Task 10 adds `salt`: spec's `ProofException` without that
 * field. Derived from it, so every other member stays in sync.
 */
export type UnsettledException = Omit<ProofException, 'salt'>;

type Substitute = Extract<RuleException, { kind: 'substitute' }>;
type ShortCircuitException = Extract<RuleException, { kind: 'shortCircuit' }>;

/** The value a `shortCircuit` imposes on an output, and the rule that carries it. */
export interface ShortCircuit {
  readonly rule: Rule;
  readonly value: JsonValue;
  readonly reason?: string;
  /**
   * The declaration of the output, which accepts `value` (`readOutputValue`; see
   * `ExceptionProcessor`). The value is as the exception wrote it: the pipeline normalizes and
   * rounds it (`OutputCombiner.impose`).
   */
  readonly declaration: OutputDeclaration;
}

/**
 * What the exceptions did. Every input rule is in exactly one of `rules` and `skipped`, except an
 * `EXCEPTION_MODEL` rule that fired, which is in neither and has its records in `applied`.
 *
 * Of the skip reasons, `INHIBITED`, `RULE_CONFLICT` and `OUTPUT_MISMATCH` (of a carrier) stop a
 * rule from firing its exceptions. `SHORT_CIRCUITED` and `INVALID_PARAMS` bear only on the
 * rule's own computation: a carrier skipped for them has still fired its exceptions.
 */
export interface ExceptionResult {
  /**
   * The rules left to evaluate, by priority descending then id@version. A substituted rule is a
   * copy with the merged `params`; the others are the input objects. `EXCEPTION_MODEL` rules are
   * never in it.
   */
  readonly rules: Rule[];
  /** The rules the exceptions excluded, by priority descending then id@version. */
  readonly skipped: SkippedRule[];
  /** The short-circuited outputs, by output name, in processing order. */
  readonly shortCircuits: Map<string, ShortCircuit>;
  /**
   * Every exception of every rule that fired, as the proof records it: by carrier in processing
   * order, then in the carrier's own order. `affected` lists, sorted by id, the `{ ruleId }` of the
   * rules each one acted on (excluded, inhibited or substituted), possibly none: an inhibit whose targets
   * were already excluded, a substitution of excluded rules, or a short-circuit outranked on its
   * output (the winner is the one in `shortCircuits`).
   */
  readonly applied: UnsettledException[];
  /**
   * The carriers that fired, in processing order: each is in the decision's `appliedRules`, with
   * no breakdown item and no trace step (R5, ruling 12).
   */
  readonly firedCarriers: Rule[];
  /**
   * The rules that cannot be computed: a carrier whose short-circuit does not match its output
   * (R33), a rule whose params a model refused (R18), a substitution that cannot apply (R31, M4).
   * They are in neither `rules` nor `skipped`.
   */
  readonly pending: PendingRule[];
  /**
   * The outputs a pending carrier's short-circuit names whose declaration is known: undetermined,
   * with that carrier as the pending feeder (R33).
   */
  readonly pendingOutputs: PendingOutput[];
  /** The copies of the rules whose params a substitution replaced (R41 asks their reads again). */
  readonly substituted: Set<Rule>;
  readonly diagnostics: Diagnostic[];
}

/** An output made undetermined by a pending carrier's short-circuit. */
export interface PendingOutput {
  readonly output: string;
  readonly carrier: Rule;
  readonly declaration: OutputDeclaration;
}

/** A rule whose exceptions fire, with the static targets of each of them. */
interface Carrier {
  readonly rule: Rule;
  readonly exceptions: readonly RuleException[];
  /** For each exception index, the rules its selector matches (other than the carrier). */
  readonly targets: ReadonlyMap<number, readonly Rule[]>;
}

/** True when both params set one key path to values that differ (canonically). */
function paramsConflict(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  for (const key of Object.keys(a)) {
    if (!Object.hasOwn(b, key)) continue;
    const left = a[key];
    const right = b[key];
    if (isPlainObject(left) && isPlainObject(right)) {
      if (paramsConflict(left, right)) return true;
    } else if (canonicalize(left) !== canonicalize(right)) {
      return true;
    }
  }
  return false;
}

/**
 * Applies the native rule exceptions (`inhibit`, `substitute`, `shortCircuit`) of a set of rules.
 *
 * Settlement computes the least fixed point of the rules before exception effects are applied. A
 * carrier fires only when settlement says so, and a carrier made pending never fires. Otherwise:
 * - one of its short-circuit values does not match the declaration of that output (the
 *   declaration of the rules in play feeding it; `DEFAULT_OUTPUT_DECLARATION` for `value` when
 *   none does), or no rule in play declares that output, or they declare it differently: it is
 *   skipped with `OUTPUT_MISMATCH`. A value matches as a contribution would
 *   (`readOutputValue`: a `decimal` takes a decimal string or a safe integer);
 * - it inhibits a carrier that already fired, i.e. one that takes precedence over it: this is a
 *   precedence conflict, which throws `ExceptionPrecedenceError` in `throw` mode and skips it with
 *   `RULE_CONFLICT` in `first` mode. Inhibiting a rule without exceptions, or a carrier not yet
 *   reached, is allowed at any priority;
 * - it conflicts with a rule of the same priority that already fired (a short-circuit of the
 *   same output, or a substitution setting a key of a common target, not yet excluded, to another
 *   value): `resolveTie` throws, naming every rule of the tie, or skips it with `RULE_CONFLICT`.
 *
 * Then short-circuits apply first (the rules of a short-circuited output are `SHORT_CIRCUITED`,
 * even if also inhibited, which the detail says), then inhibitions (`INHIBITED`), then
 * substitutions on the remaining rules, deep-merged by priority ascending so that the highest
 * priority writes last. Substituted params that the rule's model refuses skip it with
 * `INVALID_PARAMS`.
 */
export class ExceptionProcessor {
  constructor(
    private readonly models: ModelRegistry,
    private readonly crossing: Crossing = defaultCrossing(),
  ) {}

  apply(
    rules: ReadonlyArray<Rule>,
    mode: 'throw' | 'first',
    paramsFaults: ReadonlyMap<string, ParamsFault> = new Map(),
    incomingPending: ReadonlyArray<PendingRule> = [],
  ): ExceptionResult {
    const ordered = [...new Set([...rules, ...incomingPending.map((entry) => entry.rule)])].sort(
      compareByPriorityThenIdentity,
    );
    const pending = new Map<Rule, PendingRule>(incomingPending.map((entry) => [entry.rule, entry]));
    for (const rule of ordered) {
      const exceptions = exceptionsOf(rule);
      const mismatch =
        exceptions.length === 0 ? undefined : this.findOutputMismatch(rule, exceptions, ordered);
      if (mismatch === undefined || pending.has(rule)) continue;
      const at = `short-circuit of ${ruleLabel(rule)} on output ${mismatch.output}`;
      pending.set(
        rule,
        pendingRule({
          rule,
          reason: 'ERROR',
          detail: `OUTPUT_MISMATCH: ${at}: ${mismatch.why}`,
          proofDetail: `OUTPUT_MISMATCH: ${at} does not match its declaration`,
          missing: [],
          fired: false,
          shortCircuits: shortCircuitNames(rule),
        }),
      );
    }

    const allRules = [...new Set([...ordered, ...pending.keys()])].sort(
      compareByPriorityThenIdentity,
    );
    const settlement = settle(
      allRules.map((rule) => ({ rule, c: pending.has(rule) ? undefined : (1 as const) })),
    );
    const carriers = allRules
      .filter((rule) => exceptionsOf(rule).length > 0)
      .map((rule) => this.describeCarrier(rule, exceptionsOf(rule), allRules));
    const carrierByRule = new Map(carriers.map((carrier) => [carrier.rule, carrier]));
    const nativeRivals = nativeRivalIndex(carriers);
    this.throwCertainConflict(allRules, settlement, mode, carriers, carrierByRule);
    const fired = carriers.filter((carrier) => settlement.fire.get(carrier.rule) === 1);
    const firedRules = new Set(fired.map((carrier) => carrier.rule));
    const diagnostics = this.substitutionDiagnostics(fired, allRules);
    const final = new Map<Rule, SkippedRule>();
    const inhibitedBy = new Map<Rule, { carrier: Rule; index: number }>();
    const applied: UnsettledException[] = [];

    for (const rule of allRules) {
      const state = settlement.states.get(rule);
      if (state?.state === 'out' && !isIntegrityPending(pending.get(rule))) {
        pending.delete(rule);
        const detail = settlementDetail(rule, state, carrierByRule, nativeRivals, firedRules);
        final.set(rule, {
          rule,
          reason: state.reason as SkippedRule['reason'],
          detail,
          proofDetail: detail,
        });
        continue;
      }
      const carrier = carrierByRule.get(rule);
      if (state?.state === 'pending') {
        let current = pending.get(rule);
        if (
          current === undefined &&
          state.reason === 'PENDING_CARRIER' &&
          state.holder !== undefined
        ) {
          const detail = `carrier ${ruleLabel(state.holder)} is pending`;
          current = pendingRule({
            rule,
            reason: 'PENDING_CARRIER',
            detail,
            proofDetail: detail,
            missing: [],
            carrier: { ruleId: state.holder.id, version: state.holder.version },
          });
          pending.set(rule, current);
        } else if (
          current === undefined &&
          state.reason === 'PENDING_DOMINANT' &&
          state.winner !== undefined
        ) {
          const detail = `${ruleLabel(state.winner)} of dominance group ${String(groupOf(rule))} is pending`;
          current = pendingRule({
            rule,
            reason: 'PENDING_DOMINANT',
            detail,
            proofDetail: detail,
            missing: [],
          });
          pending.set(rule, current);
        } else if (
          current === undefined &&
          carrier !== undefined &&
          settlement.fire.get(rule) === 1
        ) {
          const detail = `${ruleLabel(rule)} is pending`;
          current = pendingRule({
            rule,
            reason: 'UNDETERMINED',
            detail,
            proofDetail: detail,
            missing: [],
          });
          pending.set(rule, current);
        } else if (current === undefined && carrier !== undefined) {
          const detail = `${ruleLabel(rule)} is pending`;
          current = pendingRule({
            rule,
            reason: 'UNDETERMINED',
            detail,
            proofDetail: detail,
            missing: [],
          });
          pending.set(rule, current);
        }
        if (current !== undefined && carrier !== undefined) {
          pending.set(
            rule,
            withCarrierFields(current, settlement.fire.get(rule) === 1, shortCircuitNames(rule)),
          );
        }
      }
    }

    for (const carrier of fired) {
      for (const [index, exception] of exceptionsOf(carrier.rule).entries()) {
        if (exception.kind !== 'inhibit') continue;
        for (const target of carrier.targets.get(index) ?? []) {
          if (
            settlement.states.get(target)?.reason === 'INHIBITED' &&
            settlement.states.get(target)?.winner === carrier.rule
          ) {
            inhibitedBy.set(target, { carrier: carrier.rule, index });
          }
        }
      }
    }

    const shortCircuits = new Map<string, ShortCircuit>();
    const shortCircuited = new Map<string, Rule[]>();
    const pendingOutputs: PendingOutput[] = [];
    const claims = this.resolveShortCircuits(
      allRules,
      carriers,
      fired,
      pending,
      settlement,
      shortCircuits,
      shortCircuited,
      pendingOutputs,
      final,
      inhibitedBy,
    );

    const substitutedBy = new Map<Rule, Map<number, Rule[]>>();
    const kept: Rule[] = [];
    const substituted = new Set<Rule>();
    for (const target of allRules) {
      if (final.has(target) || pending.has(target) || target.model === EXCEPTION_MODEL) continue;
      const patches: { carrier: Rule; index: number; exception: Substitute }[] = [];
      for (const carrier of [...fired].reverse()) {
        exceptionsOf(carrier.rule).forEach((exception, index) => {
          if (exception.kind === 'substitute' && carrier.targets.get(index)?.includes(target)) {
            patches.push({ carrier: carrier.rule, index, exception });
          }
        });
      }
      if (patches.length === 0) {
        const fault = paramsFaults.get(ruleLabel(target));
        if (fault !== undefined) {
          pending.set(
            target,
            pendingRule({
              rule: target,
              reason: 'ERROR',
              detail: fault.detail,
              proofDetail: fault.proofDetail,
              missing: [],
            }),
          );
        } else {
          kept.push(target);
        }
        continue;
      }
      for (const { carrier, index } of patches) {
        const byIndex = substitutedBy.get(carrier) ?? new Map<number, Rule[]>();
        byIndex.set(index, [...(byIndex.get(index) ?? []), target]);
        substitutedBy.set(carrier, byIndex);
      }
      const by = [...new Set(patches.map((patch) => ruleLabel(patch.carrier)))].join(', ');
      if (!isPlainObject(target.params)) {
        pending.set(
          target,
          pendingRule({
            rule: target,
            reason: 'ERROR',
            detail: 'INVALID_PARAMS: params are not an object',
            proofDetail: `INVALID_PARAMS: params of ${ruleLabel(target)} are not an object, substituted by ${by}`,
            missing: [],
          }),
        );
        continue;
      }
      const params = patches.reduce<unknown>(
        (merged, patch) => deepMerge(merged, patch.exception.params),
        target.params,
      );
      const refusal = this.refuseParams(target, params);
      if (refusal !== undefined) {
        const proofDetail =
          refusal.cause === 'INVALID_PARAMS'
            ? `INVALID_PARAMS: model ${target.model} refused the params of ${ruleLabel(target)} after substitution by ${by}`
            : `MODEL_ERROR: model ${target.model} of ${ruleLabel(target)} broke its contract in validateParams after substitution by ${by}`;
        pending.set(
          target,
          pendingRule({
            rule: target,
            reason: 'ERROR',
            detail: `${refusal.cause}: after substitution by ${by}: ${refusal.detail}`,
            proofDetail,
            missing: [],
          }),
        );
        continue;
      }
      const replaced = { ...target, params };
      substituted.add(replaced);
      kept.push(replaced);
    }

    for (const carrier of fired) {
      for (const [index, exception] of exceptionsOf(carrier.rule).entries()) {
        let affected: readonly Rule[];
        if (exception.kind === 'inhibit') {
          affected = (carrier.targets.get(index) ?? []).filter((target) => {
            const state = settlement.states.get(target);
            return state?.reason === 'INHIBITED' && state.winner === carrier.rule;
          });
        } else if (exception.kind === 'substitute') {
          affected = substitutedBy.get(carrier.rule)?.get(index) ?? [];
        } else {
          const output = exception.output;
          const claim = claims.get(output);
          affected = claim?.rule === carrier.rule ? (shortCircuited.get(output) ?? []) : [];
        }
        applied.push({
          ruleId: carrier.rule.id,
          version: carrier.rule.version,
          kind: exception.kind,
          ...(exception.kind === 'shortCircuit' ? { output: exception.output } : {}),
          affected: sortedIds(affected).map((ruleId) => ({ ruleId })),
          status: 'determined',
          stratum: 0,
        });
      }
    }

    for (const rule of allRules) {
      const state = settlement.states.get(rule);
      if (state?.state !== 'out' || state.reason !== 'RULE_CONFLICT') continue;
      const carrier = carrierByRule.get(rule);
      if (carrier === undefined || settlement.force.get(rule) !== 1) continue;
      const precedence = firedTargetOf(carrier, firedRules);
      if (precedence !== undefined) {
        const exception = carrier.exceptions.find(
          (candidate) =>
            candidate.kind === 'inhibit' &&
            (carrier.targets.get(carrier.exceptions.indexOf(candidate)) ?? []).includes(precedence),
        );
        if (exception !== undefined && exception.kind === 'inhibit') {
          applied.push({
            ruleId: rule.id,
            version: rule.version,
            kind: 'inhibit',
            affected: sortedIds(
              carrier.targets.get(carrier.exceptions.indexOf(exception)) ?? [],
            ).map((ruleId) => ({ ruleId })),
            status: 'conflict',
            stratum: 0,
          });
        }
        continue;
      }
      const rival = findNativeRival(rule, nativeRivals);
      if (rival !== undefined) {
        const exception = carrier.exceptions.find((candidate) => candidate.kind === 'shortCircuit');
        if (exception !== undefined) {
          applied.push({
            ruleId: rule.id,
            version: rule.version,
            kind: 'shortCircuit',
            output: exception.output,
            affected: [],
            status: 'conflict',
            stratum: 0,
          });
        }
      }
    }

    for (const [rule, entry] of pending) {
      if (carrierByRule.has(rule)) {
        pending.set(
          rule,
          withCarrierFields(entry, settlement.fire.get(rule) === 1, shortCircuitNames(rule)),
        );
      }
    }

    return {
      rules: kept,
      skipped: [...final.values()].sort((a, b) => compareByPriorityThenIdentity(a.rule, b.rule)),
      shortCircuits,
      applied,
      firedCarriers: fired.map((carrier) => carrier.rule).filter((rule) => !pending.has(rule)),
      pending: [...pending.values()].sort((a, b) => compareByPriorityThenIdentity(a.rule, b.rule)),
      pendingOutputs,
      substituted,
      diagnostics,
    };
  }

  private throwCertainConflict(
    rules: readonly Rule[],
    settlement: SettlementResult,
    mode: 'throw' | 'first',
    carriers: readonly Carrier[],
    carrierByRule: ReadonlyMap<Rule, Carrier>,
  ): void {
    if (mode !== 'throw') return;
    const fired = new Set(
      carriers
        .filter((candidate) => settlement.fire.get(candidate.rule) === 1)
        .map((candidate) => candidate.rule),
    );
    const settledRivals = new Map<Rule, Carrier[]>();
    for (const carrier of carriers) {
      for (const candidate of carriers) {
        if (
          candidate !== carrier &&
          settlement.states.get(candidate.rule)?.state !== 'pending' &&
          conflicts(candidate, carrier, new Map())
        ) {
          const list = settledRivals.get(carrier.rule) ?? [];
          list.push(candidate);
          settledRivals.set(carrier.rule, list);
        }
      }
    }
    for (const rule of rules) {
      const state = settlement.states.get(rule);
      if (state?.state !== 'out' || state.reason !== 'RULE_CONFLICT') continue;
      const carrier = carrierByRule.get(rule);
      if (carrier !== undefined) {
        const precedent = firedTargetOf(carrier, fired);
        if (precedent !== undefined) {
          throw new ExceptionPrecedenceError(
            rule.id,
            precedent.id,
            ruleLabel(rule),
            ruleLabel(precedent),
          );
        }
        const rivals = settledRivals.get(rule) ?? [];
        if (rivals.length > 0) {
          resolveTie([rule, ...rivals.map((rival) => rival.rule)], 'throw');
        }
      }
      const group = groupOf(rule);
      if (group !== undefined && state.winner?.priority === rule.priority) {
        const tied = rules.filter(
          (candidate) =>
            candidate !== rule &&
            groupOf(candidate) === group &&
            candidate.priority === rule.priority &&
            (candidate === state.winner ||
              settlement.states.get(candidate)?.reason === 'RULE_CONFLICT'),
        );
        if (tied.length > 0) resolveTie([rule, ...tied], 'throw');
      }
    }
  }

  private substitutionDiagnostics(fired: readonly Carrier[], rules: readonly Rule[]): Diagnostic[] {
    const messages = new Set<string>();
    const exceptionRulesById = new Map<string, Rule[]>();
    for (const target of rules) {
      if (target.model !== EXCEPTION_MODEL) continue;
      const list = exceptionRulesById.get(target.id) ?? [];
      list.push(target);
      exceptionRulesById.set(target.id, list);
    }
    for (const carrier of fired) {
      for (const exception of exceptionsOf(carrier.rule)) {
        if (exception.kind !== 'substitute' || exception.targets.ids === undefined) continue;
        const candidates = exception.targets.ids.flatMap((id) => exceptionRulesById.get(id) ?? []);
        for (const target of candidates) {
          if (matchesRuleSelector(target, exception.targets, carrier.rule)) {
            messages.add(
              `substitution of ${ruleLabel(carrier.rule)} has no effect on ${ruleLabel(target)}, which computes nothing`,
            );
          }
        }
      }
    }
    return [...messages].sort().map((message) => ({ source: 'engine', message }));
  }

  private resolveShortCircuits(
    rules: readonly Rule[],
    carriers: readonly Carrier[],
    fired: readonly Carrier[],
    pending: ReadonlyMap<Rule, PendingRule>,
    settlement: SettlementResult,
    shortCircuits: Map<string, ShortCircuit>,
    shortCircuited: Map<string, Rule[]>,
    pendingOutputs: PendingOutput[],
    final: Map<Rule, SkippedRule>,
    inhibitedBy: ReadonlyMap<Rule, { carrier: Rule; index: number }>,
  ): Map<string, { rule: Rule; index: number; exception: ShortCircuitException }> {
    const byOutput = new Map<string, Carrier[]>();
    for (const carrier of carriers) {
      for (const exception of carrier.exceptions) {
        if (exception.kind !== 'shortCircuit') continue;
        const output = qualifiedOutput(carrier.rule, exception.output);
        const list = byOutput.get(output);
        if (list === undefined) byOutput.set(output, [carrier]);
        else if (!list.includes(carrier)) list.push(carrier);
      }
    }
    const claims = new Map<
      string,
      { rule: Rule; index: number; exception: ShortCircuitException }
    >();
    for (const [output, candidates] of byOutput) {
      const ordered = [...candidates].sort((a, b) => compareByPriorityThenIdentity(a.rule, b.rule));
      const firedSet = new Set(fired.map((candidate) => candidate.rule));
      const firedCandidate = ordered.find((candidate) => firedSet.has(candidate.rule));
      const blocked = ordered.some(
        (candidate) =>
          pending.has(candidate.rule) &&
          !firedSet.has(candidate.rule) &&
          (firedCandidate === undefined || candidate.rule.priority >= firedCandidate.rule.priority),
      );
      if (firedCandidate !== undefined && !blocked) {
        const index = firedCandidate.exceptions.findIndex(
          (exception) =>
            exception.kind === 'shortCircuit' &&
            qualifiedOutput(firedCandidate.rule, exception.output) === output,
        );
        const exception = firedCandidate.exceptions[index];
        if (exception?.kind !== 'shortCircuit') continue;
        const [declaration] = this.declarationsOf(output, rules);
        if (declaration === undefined) continue;
        claims.set(output, { rule: firedCandidate.rule, index, exception });
        shortCircuits.set(
          output,
          exception.reason === undefined
            ? { rule: firedCandidate.rule, value: exception.value, declaration }
            : {
                rule: firedCandidate.rule,
                value: exception.value,
                reason: exception.reason,
                declaration,
              },
        );
        const affected = rules.filter((target) => {
          if (target === firedCandidate.rule || target.model === EXCEPTION_MODEL) return false;
          if (outputOf(target) !== output) return false;
          const reason = final.get(target)?.reason;
          return (
            reason === undefined ||
            reason === 'INHIBITED' ||
            reason === 'DOMINATED' ||
            reason === 'RULE_CONFLICT'
          );
        });
        for (const target of affected) {
          const inhibitor = inhibitedBy.get(target)?.carrier;
          const detail =
            `output ${output} short-circuited by ${ruleLabel(firedCandidate.rule)}` +
            (inhibitor === undefined ? '' : `; also inhibited by ${ruleLabel(inhibitor)}`);
          final.set(target, {
            rule: target,
            reason: 'SHORT_CIRCUITED',
            detail,
            proofDetail: detail,
          });
        }
        shortCircuited.set(output, affected);
      } else if (blocked) {
        const [declaration] = this.declarationsOf(output, rules);
        if (declaration !== undefined) {
          const carrier = ordered.find(
            (candidate) => pending.has(candidate.rule) && !firedSet.has(candidate.rule),
          );
          if (carrier !== undefined)
            pendingOutputs.push({ output, carrier: carrier.rule, declaration });
        }
      }
    }
    return claims;
  }

  /**
   * The first short-circuit of `rule` that its output's declarations refuse: the output, why, and
   * the declaration when exactly one is known.
   */
  private findOutputMismatch(
    rule: Rule,
    exceptions: readonly RuleException[],
    ordered: readonly Rule[],
  ): { output: string; why: string; declaration: OutputDeclaration | undefined } | undefined {
    for (const exception of exceptions) {
      if (exception.kind !== 'shortCircuit') continue;
      const { value } = exception;
      const output = qualifiedOutput(rule, exception.output);
      const declarations = this.declarationsOf(output, ordered);
      const [declaration] = declarations;
      if (declaration === undefined) {
        return { output, why: `no rule in play declares ${output}`, declaration: undefined };
      }
      if (declarations.length > 1) {
        const described = declarations.map(describeDeclaration).sort();
        return {
          output,
          why: `rules in play declare ${output} differently: ${described.join(', ')}`,
          declaration: undefined,
        };
      }
      if (readOutputValue(value, declaration) === undefined) {
        return { output, why: describeMismatch(value, declaration), declaration };
      }
    }
    return undefined;
  }

  /**
   * The distinct declarations of `output` among the rules in play feeding it (whose model is
   * registered), each `declarationOf` it, compared by `declarationKey`, except those
   * `refusesDeclaration` refuses; for the default output with no such rule,
   * `DEFAULT_OUTPUT_DECLARATION`.
   */
  private declarationsOf(output: string, ordered: readonly Rule[]): OutputDeclaration[] {
    const declarations = new Map<string, OutputDeclaration>();
    for (const rule of ordered) {
      if (rule.model === EXCEPTION_MODEL || outputOf(rule) !== output) continue;
      if (!this.models.has(rule.model)) continue;
      const declaration = declarationOf(this.models, rule);
      // Such a rule is excluded by the pipeline and does not type the output.
      if (refusesDeclaration(output, declaration)) continue;
      declarations.set(declarationKey(declaration), declaration);
    }
    if (declarations.size === 0 && output === DEFAULT_OUTPUT) {
      return [DEFAULT_OUTPUT_DECLARATION];
    }
    return [...declarations.values()];
  }

  private describeCarrier(
    rule: Rule,
    exceptions: readonly RuleException[],
    ordered: readonly Rule[],
  ): Carrier {
    const targets = new Map<number, Rule[]>();
    exceptions.forEach((exception, index) => {
      if (exception.kind === 'shortCircuit') return;
      targets.set(
        index,
        ordered.filter(
          (target) =>
            target !== rule &&
            !(exception.kind === 'substitute' && target.model === EXCEPTION_MODEL) &&
            selects(target, exception.targets),
        ),
      );
    });
    return { rule, exceptions, targets };
  }

  /** Why the rule's model refuses `params`, or `undefined` if it accepts them or is unknown. */
  private refuseParams(
    rule: Rule,
    params: unknown,
  ): { cause: 'INVALID_PARAMS' | 'MODEL_ERROR'; detail: string } | undefined {
    if (!this.models.has(rule.model)) return undefined;
    const model = this.models.get(rule.model);
    // The result crosses the boundary once, through the one reader (see `askValidateParams`).
    const verdict = askValidateParams(model, params, this.crossing, UnexpectedEngineError.foreign);
    if (verdict.kind === 'valid') return undefined;
    if (verdict.kind === 'error') return { cause: 'MODEL_ERROR', detail: verdict.detail };
    return {
      cause: 'INVALID_PARAMS',
      detail: verdict.errors === '' ? `params refused by model ${model.name}` : verdict.errors,
    };
  }
}

function shortCircuitNames(rule: Rule): string[] {
  return [
    ...new Set(
      exceptionsOf(rule)
        .flatMap((exception) => (exception.kind === 'shortCircuit' ? [exception.output] : []))
        .sort(),
    ),
  ];
}

function withCarrierFields(
  entry: PendingRule,
  fired: boolean,
  shortCircuits: readonly string[],
): PendingRule {
  return pendingRule({
    ...entry,
    fired,
    ...(fired || shortCircuits.length === 0 ? {} : { shortCircuits }),
  });
}

function isIntegrityPending(entry: PendingRule | undefined): boolean {
  return (
    entry?.reason === 'ERROR' &&
    (entry.detail.startsWith('CHECKSUM_MISMATCH:') || entry.detail.startsWith('INVALID_RULE:'))
  );
}

function qualifiedOutput(rule: Rule, output: string): string {
  return qualifyName(rule.ruleSet ?? LOCAL_RULE_SET, output);
}

function settlementDetail(
  rule: Rule,
  state: SettlementRuleState,
  carrierByRule: ReadonlyMap<Rule, Carrier>,
  nativeRivals: ReadonlyMap<Rule, Rule>,
  fired: ReadonlySet<Rule>,
): string {
  if (state.reason === 'INHIBITED') {
    return `inhibited by ${state.winner === undefined ? 'a fired carrier' : ruleLabel(state.winner)}`;
  }
  if (state.reason === 'DOMINATED' && state.winner !== undefined) {
    return `dominated by ${ruleLabel(state.winner)} (priority ${state.winner.priority}) in group ${String(groupOf(rule))}`;
  }
  if (state.reason === 'RULE_CONFLICT') {
    const carrier = carrierByRule.get(rule);
    const precedent = carrier === undefined ? undefined : firedTargetOf(carrier, fired);
    if (precedent !== undefined) {
      return `inhibits ${ruleLabel(precedent)}, which takes precedence and already fired`;
    }
    const rival = carrier === undefined ? undefined : findNativeRival(rule, nativeRivals);
    if (rival !== undefined) {
      return `tied with ${ruleLabel(rival)} at priority ${rule.priority}; the lowest id@version wins`;
    }
    if (state.winner !== undefined) {
      return `tied with ${ruleLabel(state.winner)} at priority ${rule.priority}; the lowest id@version wins`;
    }
    return `rule conflict at priority ${rule.priority}`;
  }
  return state.reason ?? 'rule excluded';
}

function findNativeRival(rule: Rule, rivals: ReadonlyMap<Rule, Rule>): Rule | undefined {
  return rivals.get(rule);
}

function nativeRivalIndex(carriers: readonly Carrier[]): Map<Rule, Rule> {
  const rivals = new Map<Rule, Rule>();
  for (const carrier of carriers) {
    const rival = carriers
      .filter(
        (candidate) => candidate.rule !== carrier.rule && conflicts(candidate, carrier, new Map()),
      )
      .map((candidate) => candidate.rule)
      .sort(compareRuleIdentity)[0];
    if (rival !== undefined) rivals.set(carrier.rule, rival);
  }
  return rivals;
}

/**
 * True when `rule` is one `selector` targets. An `EXCEPTION_MODEL` rule has no output, so a
 * selector on `outputs` never matches it.
 */
function selects(rule: Rule, selector: RuleSelector, carrier: Rule = rule): boolean {
  return matchesRuleSelector(rule, selector, carrier);
}

/** The first carrier that already fired among the targets of the inhibitions of `carrier`. */
function firedTargetOf(carrier: Carrier, fired: ReadonlySet<Rule>): Rule | undefined {
  for (const [index, targets] of carrier.targets) {
    if (carrier.exceptions[index]?.kind !== 'inhibit') continue;
    const target = targets.find((t) => fired.has(t));
    if (target !== undefined) return target;
  }
  return undefined;
}

/**
 * True when two carriers of the same priority fire contradictory exceptions: a short-circuit of
 * the same output, or substitutions setting one key of a common target, not yet excluded, to
 * different values.
 */
function conflicts(a: Carrier, b: Carrier, excluded: ReadonlyMap<Rule, SkippedRule>): boolean {
  if (a.rule.priority !== b.rule.priority) return false;
  const shortCircuitOutputs = (c: Carrier): string[] =>
    c.exceptions.flatMap((e) => (e.kind === 'shortCircuit' ? [e.output] : []));
  const outputsOfB = shortCircuitOutputs(b);
  if (shortCircuitOutputs(a).some((output) => outputsOfB.includes(output))) return true;

  const substitutions = (
    c: Carrier,
  ): { params: Substitute['params']; targets: readonly Rule[] }[] =>
    c.exceptions.flatMap((e, index) =>
      e.kind === 'substitute'
        ? [
            {
              params: e.params,
              targets: (c.targets.get(index) ?? []).filter((t) => !excluded.has(t)),
            },
          ]
        : [],
    );
  const ofB = substitutions(b);
  return substitutions(a).some((left) =>
    ofB.some(
      (right) =>
        left.targets.some((target) => right.targets.includes(target)) &&
        paramsConflict(left.params, right.params),
    ),
  );
}

function sortedIds(rules: readonly Rule[]): string[] {
  return [...new Set(rules.map((rule) => rule.id))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
