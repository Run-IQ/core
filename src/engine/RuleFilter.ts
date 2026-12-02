import { describeThrown } from '../utils/values.js';
import { isSpecError } from '../utils/brand.js';
import { ViewScope } from './frozenView.js';
import { clipFault, describeFault } from './pluginPort.js';
import type { Rule } from '../types/rule.js';
import type { EvaluationInput } from '../types/input.js';
import type { Diagnostic } from '../types/diagnostic.js';
import type { SkippedRule } from '../types/result.js';
import { pendingRule } from './ruleOutcome.js';
import type { PendingRule } from './ruleOutcome.js';
import type { ModelRegistry } from '../registry/ModelRegistry.js';
import type { DSLRegistry } from '../registry/DSLRegistry.js';
import { returnedPromise } from '../security/PluginSandbox.js';
import type { PluginSandbox } from '../security/PluginSandbox.js';
import {
  SpecError,
  canonicalize,
  comparePointers,
  isEffectiveAt,
  matchDimension,
  parsePointer,
} from '@run-iq/spec';
import type { DimensionSpec, Referential } from '@run-iq/spec';
import { isEngineErrorNamed } from '../errors/engineError.js';
import type { DSLEvaluationError } from '../errors/DSLEvaluationError.js';
import { attributeLimit, isRaisedLimit } from '../errors/EngineLimitError.js';
import { PER_VALUE_LIMITS, defaultCrossing, readVerdict } from './pluginBoundary.js';
import type { Crossing } from './pluginBoundary.js';
import { ruleLabel } from '../utils/values.js';
import { buildContext } from '../context/buildContext.js';
import { readsOf } from '../context/reads.js';
import { normalizeMeta } from '../input/normalizeMeta.js';
import type { NormalizedMeta } from '../input/normalizeMeta.js';
import { handleThrown } from '../utils/reflect.js';
import { findStratificationCycle } from './settlement.js';
import { StratificationError } from '../errors/StratificationError.js';

export interface FilterResult {
  readonly passed: readonly Rule[];
  readonly skipped: readonly SkippedRule[];
  /** The rules whose condition or reads could not be decided: pending, never excluded (I1). */
  readonly pending: readonly PendingRule[];
  /** Every rule that reached the condition stage with reads it did not declare. */
  readonly readsUndeclared: readonly Rule[];
  /** The pointers each rule's model declared reading, by `id@version` (R41). */
  readonly modelReads: ReadonlyMap<string, readonly string[]>;
  /**
   * The pointers of the evaluation context (`/revenue/total`, `/$dates/effective`) read by the
   * evaluated conditions but absent from it, unique, sorted by `comparePointers`.
   */
  readonly missingFacts: readonly string[];
  /** Non-fatal problems met while filtering (a `listVariables` that does not conform). */
  readonly diagnostics: readonly Diagnostic[];
}

type Exclusion = Pick<SkippedRule, 'reason' | 'proofDetail'> & { readonly detail: string };

/** A rule that is neither in force nor out of it: its reason, the facts it lacks, its texts. */
interface Undecided {
  readonly kind: 'pending';
  readonly reason: 'ERROR' | 'UNDETERMINED';
  readonly detail: string;
  readonly proofDetail: string;
  readonly missing: readonly string[];
}

/** A rule that cannot be evaluated: pending `ERROR` with the cause first in both texts. */
const faulted = (cause: string, detail: string, proofDetail: string): Undecided => ({
  kind: 'pending',
  reason: 'ERROR',
  detail: `${cause}: ${detail}`,
  proofDetail: `${cause}: ${proofDetail}`,
  missing: [],
});

type Outcome = Exclusion | Undecided;
const isUndecided = (outcome: Outcome): outcome is Undecided =>
  Object.hasOwn(outcome, 'kind') && (outcome as Undecided).kind === 'pending';

/** Where a rule is filtered: the canonical meta, and the context its conditions are given. */
interface Scope {
  readonly input: EvaluationInput;
  readonly meta: NormalizedMeta;
  readonly context: Readonly<Record<string, unknown>>;
}

/** A list index as D-1 writes it: `0` or digits without a leading zero. */
const LIST_INDEX = /^(0|[1-9][0-9]*)$/;

/** The engine variables whose facts are in the context before any rule runs. */
const KNOWN_VARIABLES: ReadonlySet<string> = new Set(['$dates', '$dimensions']);

/**
 * The engine variables of the output strata: in 9M1 no output is computed before conditions run,
 * so their members are known names that are always absent (OPEN-7). 9N and 9O give them values.
 */
const OUTPUT_STRATA: ReadonlySet<string> = new Set(['$outputs', '$bounds', '$selected']);

/**
 * True when the fact at `pointer` is absent from `context`: resolved segment by segment on own
 * properties only (an inherited property, `length` of a list, is not a fact), a list element by
 * its canonical index (`01` names nothing, a hole is absent), a value that is `undefined` absent,
 * a path through a non-object absent. The root is never absent. An engine variable that is not
 * built yet (`$outputs`, `$item`, `$params`...) is not a fact: it is not asked about here.
 */
function isMissing(context: Readonly<Record<string, unknown>>, pointer: string): boolean {
  const segments = parsePointer(pointer);
  const [head] = segments;
  if (head === undefined) return false;
  if (OUTPUT_STRATA.has(head)) return true;
  if (head.startsWith('$') && !KNOWN_VARIABLES.has(head)) return false;
  let current: unknown = context;
  for (const segment of segments) {
    if (Array.isArray(current)) {
      // `Number('01')` is 1, but `01` names no element: only the canonical index text does.
      const index = LIST_INDEX.test(segment) ? Number(segment) : -1;
      if (!Object.hasOwn(current, index)) return true;
      current = current[index];
    } else if (typeof current === 'object' && current !== null) {
      if (!Object.prototype.propertyIsEnumerable.call(current, segment)) return true;
      current = Reflect.get(current, segment);
    } else {
      return true;
    }
  }
  return current === undefined;
}

/** The input values of a dimension as the detail names them: one value, or `[a, b]`. */
const describeInput = (value: string | readonly string[]): string =>
  typeof value === 'string' ? value : `[${value.join(', ')}]`;

/** The referentials the dimension filter can resolve a `ref` in: none until 9Q provides them. */
const NO_REFERENTIALS: ReadonlyMap<string, Referential> = new Map();

/** A rule's dimension as the detail names it: a plain value as written, a spec in JSON. */
const describeSpec = (spec: DimensionSpec): string =>
  typeof spec === 'string' ? spec : canonicalize(spec);

/** A window that holds every instant: it only makes spec check the date it is asked about. */
export const ALWAYS_OPEN = { effectiveFrom: '0000-01-01', effectiveUntil: null };

/** A rule that spec refuses (a window, a dimension) is pending `ERROR` `INVALID_RULE`, in both modes (R16). */
function invalidRule(rule: Rule, error: SpecError, dimension?: string): Undecided {
  const label = `${rule.id}@${rule.version}`;
  return faulted(
    'INVALID_RULE',
    `Invalid rule ${label}: ${dimension === undefined ? '' : `dimension ${dimension}: `}${error.code}: ${error.message}`,
    // Spec's code, never its message (which can quote a value): D-40.
    dimension === undefined
      ? `rule ${label} has an invalid window (${error.code})`
      : `rule ${label} has an invalid dimension ${dimension} (${error.code})`,
  );
}

/** A bound as the detail names it: a civil date as written, an instant in ISO form. */
function formatDate(date: string | Date): string {
  if (typeof date === 'string') return date;
  return Number.isNaN(date.getTime()) ? 'Invalid Date' : date.toISOString();
}

export class RuleFilter {
  constructor(
    private readonly dslRegistry: DSLRegistry,
    private readonly sandbox: PluginSandbox,
    private readonly crossing: Crossing = defaultCrossing(),
    private readonly models?: ModelRegistry,
  ) {}

  /**
   * Filters `rules` for `input` at `now`. `meta` is the canonical meta of `input` when the caller
   * already has it (the engine does); otherwise it is written here (`normalizeMeta`).
   */
  async filter(
    rules: ReadonlyArray<Rule>,
    input: EvaluationInput,
    now: Date,
    meta?: NormalizedMeta,
  ): Promise<FilterResult> {
    // The evaluation date is an input: an invalid one rejects the evaluation with spec's own
    // error (INVALID_DATE), before any rule. A fault after this point is a rule's bound.
    isEffectiveAt(ALWAYS_OPEN, now);
    const canonical = meta ?? normalizeMeta(input.meta);
    // No output exists while rules are filtered: the context is the same for every rule.
    const context = buildContext(
      { data: input.data, dates: canonical.dates, dimensions: canonical.dimensions },
      { outputs: [] },
    );
    const scope: Scope = { input, meta: canonical, context };
    const passed: Rule[] = [];
    const skipped: SkippedRule[] = [];
    const pending: PendingRule[] = [];
    const readsUndeclared: Rule[] = [];
    const modelReads = new Map<string, readonly string[]>();
    const missing = new Set<string>();
    const diagnostics: Diagnostic[] = [];

    const preconditions = new Map<Rule, Outcome | null>();
    const eligible: Rule[] = [];
    for (const rule of rules) {
      const outcome = this.checkRulePreconditions(rule, scope, now);
      preconditions.set(rule, outcome);
      if (outcome === null) eligible.push(rule);
    }
    const cycle = findStratificationCycle(eligible);
    if (cycle !== undefined) {
      throw new StratificationError(cycle.map((rule) => ruleLabel(rule)));
    }

    for (const rule of rules) {
      const precondition = preconditions.get(rule) as Outcome | null;
      const outcome =
        precondition ??
        (await this.checkRuleCondition(
          rule,
          scope,
          missing,
          diagnostics,
          readsUndeclared,
          modelReads,
        ));
      if (outcome === null) {
        passed.push(rule);
      } else if (isUndecided(outcome)) {
        pending.push(
          pendingRule({
            rule,
            reason: outcome.reason,
            detail: outcome.detail,
            proofDetail: outcome.proofDetail,
            missing: outcome.missing as PendingRule['missing'],
          }),
        );
      } else {
        skipped.push({
          rule,
          reason: outcome.reason,
          detail: outcome.detail,
          proofDetail: outcome.proofDetail,
        });
      }
    }

    return {
      passed,
      skipped,
      pending,
      readsUndeclared,
      modelReads,
      missingFacts: [...missing].sort(comparePointers),
      diagnostics,
    };
  }

  private checkRulePreconditions(rule: Rule, scope: Scope, now: Date): Outcome | null {
    // 1. Date filter: half-open window [effectiveFrom, effectiveUntil)
    let active: boolean;
    try {
      active = isEffectiveAt(rule, now);
    } catch (error) {
      handleThrown(error);
      // The rule's own fault (a bound spec refuses, a civil bound with an IANA zone): it is
      // skipped; the others go on.
      if (!isSpecError(error)) throw error;
      return invalidRule(rule, error);
    }
    if (!active) {
      const until = rule.effectiveUntil === null ? 'infinity' : formatDate(rule.effectiveUntil);
      return {
        reason: 'INACTIVE_DATE',
        detail: `window [${formatDate(rule.effectiveFrom)}, ${until}), evaluated at ${formatDate(now)}`,
        // The rule's own bounds and the place of the date, never the date of the input.
        proofDetail: `window [${formatDate(rule.effectiveFrom)}, ${rule.effectiveUntil === null ? '∞' : formatDate(rule.effectiveUntil)}) does not contain /$dates/effective (UTC)`,
      };
    }

    // 2. Tag filter
    const inputTags = scope.input.meta.tags;
    if (inputTags && inputTags.length > 0 && rule.tags.length > 0) {
      const hasIntersection = rule.tags.some((tag) => inputTags.includes(tag));
      if (!hasIntersection) {
        return {
          reason: 'TAG_MISMATCH',
          detail: `rule tags [${rule.tags.join(', ')}], input tags [${inputTags.join(', ')}]`,
          proofDetail: `tags: rule [${rule.tags.join(', ')}], input /meta/tags`,
        };
      }
    }

    // 3. Dimension filter, by spec's matchDimension
    const inputDimensions = scope.meta.dimensions;
    // The gate is the canonical meta, the one that is recorded: an input decides by it alone.
    if (rule.dimensions !== undefined) {
      // The civil date of the evaluation, in UTC: 9P refines it (the rule's reference date).
      const on = now.toISOString().slice(0, 10);
      for (const [key, spec] of Object.entries(rule.dimensions)) {
        const actual = Object.hasOwn(inputDimensions, key) ? inputDimensions[key] : undefined;
        const rulePart = `${key}: rule ${describeSpec(spec)}`;
        if (actual === undefined) {
          const pointer = `/$dimensions/${key}`;
          return {
            kind: 'pending',
            reason: 'UNDETERMINED',
            detail: `${rulePart}, input has no ${key}`,
            proofDetail: `${rulePart}, input ${pointer}`,
            missing: [pointer],
          };
        }
        let match: ReturnType<typeof matchDimension>;
        try {
          match = matchDimension(spec, actual, on, NO_REFERENTIALS);
        } catch (error) {
          handleThrown(error);
          if (!isSpecError(error)) throw error;
          // An input value spec cannot read is the input's fault: the evaluation is rejected
          // with spec's error, unchanged. Anything else is the rule's (a spec or a referential
          // it names): the rule is skipped, never counted as a mismatch.
          if (error.code === 'INVALID_INPUT') throw error;
          return invalidRule(rule, error, key);
        }
        if (match.result !== true) {
          // An `unknown` membership excludes the rule: core's choice, 9Q decides it.
          const unknown = match.result === 'unknown' ? ` (unknown: ${match.why})` : '';
          return {
            reason: 'DIMENSION_MISMATCH',
            detail: `${rulePart}, input ${describeInput(actual)}${unknown}`,
            proofDetail: `${rulePart}, input /$dimensions/${key}`,
          };
        }
      }
    }
    return null;
  }

  private async checkRuleCondition(
    rule: Rule,
    scope: Scope,
    missing: Set<string>,
    diagnostics: Diagnostic[],
    readsUndeclared: Rule[],
    modelReads: Map<string, readonly string[]>,
  ): Promise<Outcome | null> {
    // 4. Reads and condition. The reads are asked once per rule that reaches this stage (D-39):
    // the condition's DSL and the rule's model.
    const evaluator =
      rule.condition === undefined ? undefined : this.dslRegistry.get(rule.condition.dsl);
    if (rule.condition !== undefined && evaluator === undefined) {
      return faulted(
        'DSL_NOT_FOUND',
        `DSL not found: ${rule.condition.dsl}`,
        `condition of ${ruleLabel(rule)} names DSL ${rule.condition.dsl}, not registered`,
      );
    }
    const model =
      this.models !== undefined && this.models.has(rule.model)
        ? this.models.get(rule.model)
        : undefined;
    const reads = readsOf(rule, evaluator, model, this.crossing);
    for (const problem of reads.problems) {
      if (problem.kind === 'invalid-index') continue;
      diagnostics.push({ source: 'engine', message: problem.message });
    }
    // A fault of the rule, found before anything is evaluated (D-1, D-3, I29).
    const label = ruleLabel(rule);
    const index = reads.problems.find((problem) => problem.kind === 'invalid-index');
    if (index !== undefined) {
      const text = `reads ${index.pointer ?? ''}, '-' is not an index`;
      return faulted('INVALID_RULE', text, text);
    }
    for (const pointer of reads.pointers) {
      const [head] = parsePointer(pointer);
      if (
        head !== undefined &&
        head.startsWith('$') &&
        !KNOWN_VARIABLES.has(head) &&
        !OUTPUT_STRATA.has(head)
      ) {
        const text = `reads /${head}, not available`;
        return faulted('INVALID_RULE', text, text);
      }
    }
    if (!reads.declared) readsUndeclared.push(rule);
    if (reads.modelPointers.length > 0) modelReads.set(label, reads.modelPointers);
    const absent = [
      ...new Set(reads.pointers.filter((pointer) => isMissing(scope.context, pointer))),
    ].sort(comparePointers);
    for (const pointer of absent) missing.add(pointer);

    if (rule.condition === undefined || evaluator === undefined) return null;
    const threeValued = evaluator.capabilities?.threeValued === true;
    // A two-valued DSL is never asked about a condition that reads an absent fact: the engine
    // does not let `null < 1000` decide (C2).
    if (!threeValued && reads.declared && absent.length > 0) {
      const text = `condition reads ${absent.join(', ')}, absent`;
      return {
        kind: 'pending',
        reason: 'UNDETERMINED',
        detail: text,
        proofDetail: text,
        missing: absent,
      };
    }

    const views = new ViewScope();
    let ran: Awaited<ReturnType<PluginSandbox['runDSL']>>;
    try {
      ran = await this.sandbox.runDSL(
        evaluator,
        views.trapped(rule.condition.value),
        views.trapped(scope.context),
        threeValued ? 'evaluateTruth' : 'evaluate',
      );
    } catch (error) {
      handleThrown(error);
      const text = isEngineErrorNamed(error, 'DSLEvaluationError')
        ? describeFault((error as DSLEvaluationError).originalError)
        : undefined;
      const detail = clipFault(views.wrote ?? text ?? describeThrown(error));
      this.crossing.budget.addText(detail);
      const promised = returnedPromise(error);
      const proof =
        views.wrote !== undefined
          ? `condition of ${label} wrote to its input`
          : promised
            ? `condition of ${label} returned a promise`
            : `condition of ${label} threw`;
      return faulted('DSL_ERROR', detail, proof);
    }
    // A refused write taints the call even when the DSL caught it and answered (AE4).
    if (views.wrote !== undefined) {
      this.crossing.budget.addText(views.wrote);
      return faulted(
        'DSL_ERROR',
        clipFault(views.wrote),
        `condition of ${label} wrote to its input`,
      );
    }
    // A DSL that came back past the deadline of the evaluation rejects it (R43).
    this.crossing.deadline?.();
    const { answer, elapsedMs, limitMs } = ran;
    // A verdict that came back past `timeout.dsl` is discarded (M2, D-10).
    if (elapsedMs > limitMs) {
      return faulted(
        'TIMEOUT',
        `condition exceeded ${limitMs} ms`,
        `condition of ${label} exceeded ${limitMs} ms`,
      );
    }
    let verdict: unknown;
    try {
      verdict = readVerdict(answer, this.crossing, `condition of ${label}`);
      if (views.wrote !== undefined) throw new Error(views.wrote);
    } catch (error) {
      handleThrown(error);
      // A verdict past a bound of one value is that rule's fault; every other bound is the
      // evaluation's (B68).
      if (isRaisedLimit(error) && !PER_VALUE_LIMITS.has(error.limit)) {
        throw attributeLimit(error, `dsl:${rule.condition.dsl}`);
      }
      const detail = clipFault(views.wrote ?? describeThrown(error));
      this.crossing.budget.addText(detail);
      const proof =
        views.wrote !== undefined
          ? `condition of ${label} wrote to its input`
          : isRaisedLimit(error)
            ? `condition of ${label} returned a verdict past ${error.limit}`
            : `condition of ${label} returned an unreadable verdict`;
      return faulted('DSL_ERROR', detail, proof);
    }

    if (!threeValued) return this.twoValued(verdict, label);
    return this.threeValuedVerdict(verdict, label, absent);
  }

  /** The strict verdict of a two-valued DSL: only `true` or `false` (I1, no truthiness). */
  private twoValued(verdict: unknown, label: string): Outcome | null {
    if (verdict === true) return null;
    if (verdict === false) return FALSE_CONDITION;
    const type = verdict === null ? 'null' : Array.isArray(verdict) ? 'array' : typeof verdict;
    return faulted(
      'DSL_ERROR',
      `condition returned a non-boolean (${type})`,
      `condition of ${label} returned a non-boolean (${type})`,
    );
  }

  /** The truth result of a three-valued DSL: a plain object with `value` and maybe `boundedReads`. */
  private threeValuedVerdict(verdict: unknown, label: string, absent: string[]): Outcome | null {
    const malformed = (why: string): Undecided =>
      faulted(
        'DSL_ERROR',
        `condition returned a malformed truth result: ${why}`,
        `condition of ${label} returned a malformed truth result`,
      );
    if (typeof verdict !== 'object' || verdict === null || Array.isArray(verdict)) {
      return malformed('not an object');
    }
    const record = verdict as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (key !== 'value' && key !== 'boundedReads') return malformed(`unknown key ${key}`);
    }
    const { value, boundedReads } = record;
    if (value !== true && value !== false && value !== 'unknown') {
      return malformed('value is not true, false or unknown');
    }
    // No output has bounds in 9M1: any bounded read is refused.
    if (boundedReads !== undefined && (!Array.isArray(boundedReads) || boundedReads.length > 0)) {
      return malformed('boundedReads names a read that has no bounds');
    }
    if (value === true) return null;
    if (value === false) return FALSE_CONDITION;
    const text =
      absent.length === 0
        ? 'condition is unknown'
        : `condition is unknown; absent: ${absent.join(', ')}`;
    return {
      kind: 'pending',
      reason: 'UNDETERMINED',
      detail: text,
      proofDetail: text,
      missing: absent,
    };
  }
}

/** A condition that held false: excluded, with the text of 9L (D-30; `explain` comes with 12A). */
const FALSE_CONDITION: Exclusion = {
  reason: 'CONDITION_FALSE',
  detail: 'condition evaluated to false',
  proofDetail: 'condition evaluated to false',
};
