import { EXCEPTION_MODEL, comparePointers, parsePointer } from '@run-iq/spec';
import type { JsonPointer } from '@run-iq/spec';
import { handleThrown } from '../utils/reflect.js';
import { DEFAULT_OUTPUT, DEFAULT_OUTPUT_DECLARATION } from '@run-iq/spec';
import type { JsonValue, OutputDeclaration } from '@run-iq/spec';
import type { Rule } from '../types/rule.js';
import type { EvaluationInput } from '../types/input.js';
import type { BreakdownItem, SkippedRule } from '../types/result.js';
import type { DecisionOutput } from '../types/output.js';
import type { ModelRegistry } from '../registry/ModelRegistry.js';
import { findNonJson, isJsonValue } from '../utils/json.js';
import { describeThrown, isPlainObject, ruleLabel } from '../utils/values.js';
import type { ShortCircuit } from './ExceptionProcessor.js';
import type { TraceBuilder } from './TraceBuilder.js';
import { OutputCombiner } from './OutputCombiner.js';
import {
  PER_VALUE_LIMITS,
  causesOf,
  defaultCrossing,
  isReadFailure,
  readBounded,
} from './pluginBoundary.js';
import type { Budget } from './pluginBoundary.js';
import { clip } from '../utils/frozenCopy.js';
import { attributeLimit, isRaisedLimit, raiseLimit } from '../errors/EngineLimitError.js';
import { ViewScope } from './frozenView.js';
import { clipFault } from './pluginPort.js';
import { UnexpectedEngineError } from '../errors/UnexpectedEngineError.js';
import type { EngineLimits } from '../limits.js';
import type { Contribution } from './OutputCombiner.js';
import { pendingRule } from './ruleOutcome.js';
import { isUndetermined } from './undetermined.js';
import { isMalformedUndetermined, readUndetermined, readsOfModel } from '../context/reads.js';
import type { Crossing } from './pluginBoundary.js';
import type { PendingRule } from './ruleOutcome.js';
import type { PendingOutput } from './ExceptionProcessor.js';
import { compareByPriorityThenIdentity, compareRuleIdentity } from './resolveTie.js';
import {
  declarationKey,
  declarationOf,
  describeDeclaration,
  outputOf,
  refusesDeclaration,
} from './outputDeclaration.js';

export interface PipelineResult {
  /** Every output by name, in name order; `value` is always there (0 when no rule feeds it). */
  readonly outputs: Record<string, DecisionOutput> & { readonly value: DecisionOutput };
  /** One item per contribution that entered the decision, in the order of the trace steps. */
  readonly breakdown: BreakdownItem[];
  /** The rules whose computation or short-circuit entered the decision. */
  readonly applied: Rule[];
  /** The rules excluded here, by priority descending then id@version. */
  readonly skipped: SkippedRule[];
  /** The rules this stage could not compute (pending `ERROR`), by priority then id@version. */
  readonly pending: PendingRule[];
  /** Rules whose model reads were asked again after a substitution, and whether they declared them. */
  readonly rereads: Array<{ rule: Rule; declared: boolean }>;
}

/** A contribution as the breakdown and the trace record it. */
interface Step {
  readonly rule: Rule;
  readonly output: string;
  readonly contribution: unknown;
  /** The contribution before rounding, when the output's rounding changed it. */
  readonly unrounded?: JsonValue;
  readonly modelUsed: string;
  readonly detail: unknown;
  readonly durationMs: number;
}

const sameRule = (a: Rule, b: Rule): boolean => a.id === b.id && a.version === b.version;

/**
 * Splits what a model returned into its value and detail. A plain object with an own `value` is
 * a `CalculationOutput`, except for an `object` output, where it must have no key other than
 * `value` and `detail`; anything else is the value itself.
 */
function readCalculation(
  raw: unknown,
  declaration: OutputDeclaration,
):
  | { readonly kind: 'value'; readonly value: unknown; readonly detail: unknown }
  | { readonly kind: 'extra'; readonly keys: string[] } {
  if (isPlainObject(raw) && Object.hasOwn(raw, 'value')) {
    const extra = Object.keys(raw).filter((key) => key !== 'value' && key !== 'detail');
    if (extra.length === 0) {
      return {
        kind: 'value',
        value: raw['value'],
        detail: Object.hasOwn(raw, 'detail') ? raw['detail'] : undefined,
      };
    }
    // An object output keeps the whole object as its value; any other type has no member to give
    // a key beside `value` and `detail` (M3): the model returned something it was not asked for.
    if (declaration.type !== 'object') return { kind: 'extra', keys: extra };
  }
  return { kind: 'value', value: raw, detail: undefined };
}

const emptyDefaultOutput = (): DecisionOutput => ({
  name: DEFAULT_OUTPUT,
  type: DEFAULT_OUTPUT_DECLARATION.type,
  combine: DEFAULT_OUTPUT_DECLARATION.combine,
  value: 0,
  status: 'determined',
  contributors: [],
  pending: [],
});

/**
 * Computes the rules and combines their contributions output by output (see `OutputCombiner`).
 *
 * - A short-circuited output takes the imposed value, read and rounded as a contribution would
 *   be (`OutputCombiner.impose`), with its carrier as only contributor. A
 *   carrier feeding its own short-circuited output is applied without being computed; any other
 *   rule left feeding it is skipped with `SHORT_CIRCUITED`.
 * - Rules feeding one output with different declarations (`model.output`, compared by
 *   `declarationKey`) are all skipped with `OUTPUT_MISMATCH`, without being computed, and the
 *   output is absent.
 * - A rule feeding `value` with a declaration other than a number is skipped with
 *   `OUTPUT_MISMATCH`, without being computed: `result.value` stays a number.
 * - A computed value that is not JSON is skipped with `OUTPUT_MISMATCH`, naming where.
 * - A step records the contribution as it entered the output (canonical for a `decimal`,
 *   rounded under `rounding.at: 'contribution'`), and `unrounded` only when rounding changed it.
 *
 * Applied rules, breakdown items and trace steps are by priority descending, then id@version,
 * then output name, whatever the order of `rules`.
 */
/** The proof text of a model that wrote into its arguments: the model and the rule, never the pointer it wrote to. */
function writeProof(rule: Rule): string {
  return `MODEL_ERROR: model ${rule.model} of ${ruleLabel(rule)} wrote to its input`;
}

export class ExecutionPipeline {
  constructor(
    private readonly modelRegistry: ModelRegistry,
    private readonly conflictMode: 'throw' | 'first',
    private readonly limits: Readonly<EngineLimits>,
    private readonly budget: Budget = defaultCrossing().budget,
    private readonly deadline: () => void = () => undefined,
  ) {}

  execute(
    rules: ReadonlyArray<Rule>,
    input: EvaluationInput,
    traceBuilder: TraceBuilder,
    shortCircuits: ReadonlyMap<string, ShortCircuit>,
    inputNodes: number,
    pendingRules: ReadonlyArray<PendingRule> = [],
    pendingOutputs: ReadonlyArray<PendingOutput> = [],
    modelReads: ReadonlyMap<string, readonly string[]> = new Map(),
    substituted: ReadonlySet<Rule> = new Set(),
  ): PipelineResult {
    const outputs = new Map<string, DecisionOutput>();
    const steps: Step[] = [];
    const applied: Rule[] = [];
    const skipped: SkippedRule[] = [];
    /** The rules this stage could not compute: pending `ERROR`, never excluded. */
    const own: PendingRule[] = [];
    const rereads: Array<{ rule: Rule; declared: boolean }> = [];

    // A short-circuit step may cite a carrier that a later stage skipped (dominance...): its
    // exceptions fired and are final. `detail.shortCircuit` marks these steps.
    for (const [name, shortCircuit] of shortCircuits) {
      const { rule, value, reason, declaration } = shortCircuit;
      const imposed = OutputCombiner.impose(name, declaration, rule, value);
      outputs.set(name, imposed.output);
      steps.push({
        rule,
        output: name,
        contribution: imposed.recorded.value,
        ...(imposed.recorded.unrounded === undefined
          ? {}
          : { unrounded: imposed.recorded.unrounded }),
        modelUsed: rule.model,
        detail: { shortCircuit: reason ?? null },
        durationMs: 0,
      });
    }

    const feeding = new Map<string, Rule[]>();
    const pendingOutputNames = new Set(pendingOutputs.map((entry) => entry.output));
    for (const rule of [...rules].sort(compareByPriorityThenIdentity)) {
      const name = outputOf(rule);
      const shortCircuit = shortCircuits.get(name);
      if (shortCircuit === undefined) {
        if (!pendingOutputNames.has(name)) {
          const feeders = feeding.get(name);
          if (feeders === undefined) feeding.set(name, [rule]);
          else feeders.push(rule);
        }
      } else if (sameRule(rule, shortCircuit.rule)) {
        applied.push(rule);
      } else {
        const shortCircuited = `output ${name} short-circuited by ${ruleLabel(shortCircuit.rule)}`;
        skipped.push({
          rule,
          reason: 'SHORT_CIRCUITED',
          detail: shortCircuited,
          proofDetail: shortCircuited,
        });
      }
    }

    for (const [name, candidates] of feeding) {
      const declared = [];
      for (const rule of candidates) {
        const declaration = declarationOf(this.modelRegistry, rule);
        if (refusesDeclaration(name, declaration)) {
          own.push(
            pendingRule({
              rule,
              reason: 'ERROR',
              detail: `OUTPUT_MISMATCH: output ${name} must be a number: ${ruleLabel(rule)} declares it ${describeDeclaration(declaration)}`,
              proofDetail: `OUTPUT_MISMATCH: output ${name} must be a number: ${ruleLabel(rule)} declares it ${describeDeclaration(declaration)}`,
              missing: [],
            }),
          );
        } else {
          declared.push({ rule, declaration });
        }
      }
      const feeders = declared.map((d) => d.rule);
      const [first] = declared;
      if (first === undefined) continue;
      const declaration = first.declaration;
      if (new Set(declared.map((d) => declarationKey(d.declaration))).size > 1) {
        const described = [...declared]
          .sort((a, b) => compareRuleIdentity(a.rule, b.rule))
          .map((d) => `${ruleLabel(d.rule)} ${describeDeclaration(d.declaration)}`)
          .join('; ');
        for (const rule of feeders) {
          own.push(
            pendingRule({
              rule,
              reason: 'ERROR',
              detail: `OUTPUT_MISMATCH: rules feeding output ${name} declare it differently: ${described}`,
              proofDetail: `OUTPUT_MISMATCH: rules feeding output ${name} declare it differently: ${described}`,
              missing: [],
            }),
          );
        }
        continue;
      }

      const contributions: Contribution[] = [];
      const computed = new Map<Rule, Step>();
      for (const rule of feeders) {
        // A model that reads an output never reads one without a value (D-33): in 9M1 no output has
        // one before the models run, so it is not called and the rule is pending (R41). Reads of
        // `$bounds`, `$selected` and of absent facts never block the call.
        const model = this.modelRegistry.get(rule.model);
        let declaredReads: readonly string[] = modelReads.get(ruleLabel(rule)) ?? [];
        if (substituted.has(rule)) {
          // A substitution changed the params: the model is asked what it reads with the final
          // ones, and that answer decides (R26, R27, R41; ruling 19).
          const again = readsOfModel(rule, model, this.crossing());
          rereads.push({ rule, declared: again.declared });
          const index = again.problems.find((problem) => problem.kind === 'invalid-index');
          const unavailable = again.modelPointers.find((pointer) => {
            const [head] = parsePointer(pointer);
            return (
              head !== undefined &&
              head.startsWith('$') &&
              head !== '$dates' &&
              head !== '$dimensions' &&
              head !== '$outputs' &&
              head !== '$bounds' &&
              head !== '$selected'
            );
          });
          const fault =
            index !== undefined
              ? `reads ${index.pointer ?? ''}, '-' is not an index`
              : unavailable === undefined
                ? undefined
                : `reads /${parsePointer(unavailable)[0] ?? ''}, not available`;
          if (fault !== undefined) {
            own.push(
              pendingRule({
                rule,
                reason: 'ERROR',
                detail: `INVALID_RULE: ${fault}`,
                proofDetail: `INVALID_RULE: ${fault}`,
                missing: [],
              }),
            );
            continue;
          }
          declaredReads = again.modelPointers;
        }
        const valueReads = declaredReads.filter(
          (pointer) => parsePointer(pointer)[0] === '$outputs',
        );
        if (valueReads.length > 0) {
          const text = `model ${rule.model} reads ${valueReads.join(', ')}, which has no value`;
          own.push(
            pendingRule({
              rule,
              reason: 'UNDETERMINED',
              detail: text,
              proofDetail: text,
              missing: [...new Set(valueReads)].sort(comparePointers) as JsonPointer[],
            }),
          );
          continue;
        }
        const start = performance.now();
        // The model gets write-trapping views of the engine's frozen data: a write into them is
        // refused with a dedicated error, and the rule that wrote is excluded by that class.
        let raw: unknown;
        const views = new ViewScope();
        try {
          raw = model.calculate(
            views.trapped(input.data),
            views.trapped(rule),
            views.trapped(rule.params),
          );
        } catch (error) {
          handleThrown(error);
          if (views.wrote === undefined) throw UnexpectedEngineError.foreign(error);
          // The call came back (a refused write it did not survive): the deadline first (R43).
          this.deadline();
          own.push(
            pendingRule({
              rule,
              reason: 'ERROR',
              detail: `MODEL_ERROR: ${views.wrote}`,
              proofDetail: writeProof(rule),
              missing: [],
            }),
          );
          continue;
        }
        // The model came back: past the deadline of the evaluation it rejects it, whatever it
        // answered (an undetermined value, a write, an output past a bound included) (R43).
        this.deadline();
        // A refused write taints the call even when the model caught the error and returned
        // normally: the slot of the call is set, so the rule is excluded (AE4).
        if (views.wrote !== undefined) {
          own.push(
            pendingRule({
              rule,
              reason: 'ERROR',
              detail: `MODEL_ERROR: ${views.wrote}`,
              proofDetail: writeProof(rule),
              missing: [],
            }),
          );
          continue;
        }
        // A value the model marked `undetermined` is read once, before anything else reads it (R40).
        if (isUndetermined(raw)) {
          const labelOf = ruleLabel(rule);
          try {
            const said = readUndetermined(
              raw,
              this.crossing(),
              `model ${rule.model} of ${labelOf}`,
            );
            const reason = said.reason === undefined ? '' : `: ${clip(said.reason)}`;
            own.push(
              pendingRule({
                rule,
                reason: 'UNDETERMINED',
                detail: `model ${rule.model} returned undetermined${reason}`,
                // The reason is the model's text: never in the proof.
                proofDetail: `model ${rule.model} of ${labelOf} returned undetermined`,
                missing: [...new Set(said.missing)].sort(comparePointers),
              }),
            );
          } catch (error) {
            handleThrown(error);
            if (!isMalformedUndetermined(error)) throw error;
            own.push(
              pendingRule({
                rule,
                reason: 'ERROR',
                detail: `OUTPUT_MISMATCH: output ${name}: the model returned a malformed undetermined result: ${error.message}`,
                proofDetail: `OUTPUT_MISMATCH: model ${rule.model} of ${labelOf} returned a malformed undetermined result`,
                missing: [],
              }),
            );
          }
          continue;
        }
        // What the model returns is data the engine copies once, bounded (`maxRuleLeaves` nodes,
        // `maxInputDepth` levels) and without recursion: never a view it was handed, never a cycle
        // or a depth that would overflow the stack. A property of it that throws is the model's
        // own throw (a refused write into a view is that rule's `MODEL_ERROR`, as in `calculate`).
        try {
          raw = readBounded(raw, this.limits, `output ${name}`, {
            leafLimit: 'maxRuleLeaves',
            budget: this.budget,
          });
        } catch (error) {
          handleThrown(error);
          // The budget of the evaluation is the engine's bound, not that rule's fault.
          if (isRaisedLimit(error) && error.limit === 'maxHookLeaves') {
            throw attributeLimit(error, `model:${rule.model}`);
          }
          // An output past a bound of one value is that rule's fault (a fault stops at what it
          // touches); the budget of the whole evaluation is the engine's (B68).
          if (isRaisedLimit(error) && PER_VALUE_LIMITS.has(error.limit)) {
            own.push(
              pendingRule({
                rule,
                reason: 'ERROR',
                detail: `MODEL_ERROR: ${clipFault(error.message)}`,
                proofDetail: `MODEL_ERROR: model ${rule.model} of ${ruleLabel(rule)} returned an output past ${error.limit}`,
                missing: [],
              }),
            );
            continue;
          }
          const causes = isReadFailure(error) ? causesOf(error) : [];
          if (views.wrote !== undefined) {
            own.push(
              pendingRule({
                rule,
                reason: 'ERROR',
                detail: `MODEL_ERROR: ${views.wrote}`,
                proofDetail: writeProof(rule),
                missing: [],
              }),
            );
            continue;
          }
          if (causes.length > 0) throw UnexpectedEngineError.foreign(causes[0]);
          own.push(
            pendingRule({
              rule,
              reason: 'ERROR',
              detail: `OUTPUT_MISMATCH: output ${name}: the model returned a value that cannot be copied: ${clip(describeThrown(error))}`,
              proofDetail: `OUTPUT_MISMATCH: output ${name} of ${ruleLabel(rule)} cannot be copied`,
              missing: [],
            }),
          );
          continue;
        }
        // A write made while the engine read the output (a getter of it) and caught by the model
        // taints the call as well: the slot is set, so the rule is excluded (AG2).
        if (views.wrote !== undefined) {
          own.push(
            pendingRule({
              rule,
              reason: 'ERROR',
              detail: `MODEL_ERROR: ${views.wrote}`,
              proofDetail: writeProof(rule),
              missing: [],
            }),
          );
          continue;
        }
        const durationMs = Math.round((performance.now() - start) * 100) / 100;
        const read = readCalculation(raw, declaration);
        if (read.kind === 'extra') {
          own.push(
            pendingRule({
              rule,
              reason: 'ERROR',
              detail: `OUTPUT_MISMATCH: output ${name}: the model returned keys other than value and detail: ${clip(read.keys.join(', '))}`,
              // The keys are the model's text: never in the proof.
              proofDetail: `OUTPUT_MISMATCH: model ${rule.model} of ${ruleLabel(rule)} returned keys other than value and detail`,
              missing: [],
            }),
          );
          continue;
        }
        const { value, detail } = read;
        if (!isJsonValue(value)) {
          own.push(
            pendingRule({
              rule,
              reason: 'ERROR',
              detail: `OUTPUT_MISMATCH: output ${name}: the value is not JSON at ${findNonJson(value) ?? '$'}`,
              proofDetail: `OUTPUT_MISMATCH: model ${rule.model} of ${ruleLabel(rule)} returned a value that is not JSON`,
              missing: [],
            }),
          );
          continue;
        }
        contributions.push({ rule, value });
        computed.set(rule, {
          rule,
          output: name,
          contribution: value,
          modelUsed: model.name,
          detail,
          durationMs,
        });
      }

      const combined = OutputCombiner.combine(name, declaration, contributions, this.conflictMode);
      skipped.push(...combined.skipped);
      own.push(...combined.pending);
      if (combined.output !== undefined) outputs.set(name, combined.output);
      for (const [rule, step] of computed) {
        const recorded = combined.recorded.get(rule);
        if (recorded === undefined) continue; // skipped by the combination
        applied.push(rule);
        steps.push({
          ...step,
          contribution: recorded.value,
          ...(recorded.unrounded === undefined ? {} : { unrounded: recorded.unrounded }),
        });
      }
    }

    for (const { output, carrier } of pendingOutputs) {
      for (const rule of rules) {
        if (rule.model === EXCEPTION_MODEL || outputOf(rule) !== output) continue;
        if (own.some((entry) => entry.rule === rule)) continue;
        own.push(
          pendingRule({
            rule,
            reason: 'PENDING_CARRIER',
            detail: `carrier ${ruleLabel(carrier)} is pending`,
            proofDetail: `carrier ${ruleLabel(carrier)} is pending`,
            missing: [],
            carrier: { ruleId: carrier.id, version: carrier.version },
          }),
        );
      }
    }

    steps.sort(
      (a, b) =>
        compareByPriorityThenIdentity(a.rule, b.rule) ||
        (a.output < b.output ? -1 : a.output > b.output ? 1 : 0),
    );
    // Every step of the trace records the input it was computed on, and the record writes it each
    // time: the cost of the trace is the nodes of the input times the number of steps, which no
    // bound on either one alone holds. Past `maxTraceNodes` the evaluation is refused, by name.
    const traceNodes = inputNodes * steps.length;
    if (traceNodes > this.limits.maxTraceNodes) {
      throw raiseLimit('maxTraceNodes', this.limits.maxTraceNodes, traceNodes);
    }
    for (const step of steps) {
      const { rule } = step;
      traceBuilder.addStep({
        ruleId: rule.id,
        ruleVersion: rule.version,
        output: step.output,
        ...(rule.sourceRef === undefined ? {} : { sourceRef: rule.sourceRef }),
        conditionResult: true,
        conditionDetail: rule.condition?.value ?? null,
        modelUsed: step.modelUsed,
        // The engine's own frozen copy of the data, shared by every step: nothing can change it.
        inputSnapshot: input.data,
        contribution: step.contribution,
        ...(step.unrounded === undefined ? {} : { unrounded: step.unrounded }),
        detail: step.detail,
        durationMs: step.durationMs,
        dslUsed: rule.condition?.dsl,
      });
    }

    this.markUndetermined(outputs, [...pendingRules, ...own], pendingOutputs);
    const value = outputs.get(DEFAULT_OUTPUT) ?? emptyDefaultOutput();
    outputs.set(DEFAULT_OUTPUT, value);
    const named = Object.fromEntries([...outputs].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

    return {
      outputs: { ...named, value },
      breakdown: steps.map((step) => ({
        ruleId: step.rule.id,
        ruleVersion: step.rule.version,
        ...(step.rule.sourceRef === undefined ? {} : { sourceRef: step.rule.sourceRef }),
        output: step.output,
        contribution: step.contribution,
        ...(step.unrounded === undefined ? {} : { unrounded: step.unrounded }),
        modelUsed: step.modelUsed,
        detail: step.detail,
      })),
      applied: applied.sort(compareByPriorityThenIdentity),
      skipped: skipped.sort((a, b) => compareByPriorityThenIdentity(a.rule, b.rule)),
      pending: own.sort((a, b) => compareByPriorityThenIdentity(a.rule, b.rule)),
      rereads,
    };
  }

  /**
   * An output fed by at least one pending rule is undetermined, whatever the other contributions
   * (I5, R12): its value is dropped, its contributors stay, its `pending` lists the ids of the
   * pending feeders in contribution order. An output with no candidate is created from the first
   * pending feeder, like a candidate would have been (R13).
   */
  /** The crossing of this evaluation: its limits, its budget, its deadline. */
  markLate(
    outputs: Record<string, DecisionOutput>,
    pendingRules: ReadonlyArray<PendingRule>,
  ): Record<string, DecisionOutput> {
    const map = new Map(Object.entries(outputs));
    this.markUndetermined(map, pendingRules, []);
    return Object.fromEntries([...map].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  }

  private crossing(): Crossing {
    return { limits: this.limits, budget: this.budget, deadline: this.deadline };
  }

  private markUndetermined(
    outputs: Map<string, DecisionOutput>,
    pendingRules: ReadonlyArray<PendingRule>,
    pendingOutputs: ReadonlyArray<PendingOutput>,
  ): void {
    const feeders = new Map<string, Rule[]>();
    for (const pending of [...pendingRules].sort((a, b) =>
      compareByPriorityThenIdentity(a.rule, b.rule),
    )) {
      // An exception rule feeds no output: a pending carrier marks none (spec section 2).
      if (pending.rule.model === EXCEPTION_MODEL) continue;
      const name = outputOf(pending.rule);
      const list = feeders.get(name);
      if (list === undefined) feeders.set(name, [pending.rule]);
      else list.push(pending.rule);
    }
    // A pending carrier's short-circuit makes its output undetermined when a declaration is known
    // (R33): the carrier is that output's pending feeder.
    const named = new Map<string, OutputDeclaration>();
    for (const { output, carrier, declaration } of pendingOutputs) {
      const list = feeders.get(output);
      if (list === undefined) feeders.set(output, [carrier]);
      else if (!list.includes(carrier)) list.push(carrier);
      named.set(output, declaration);
    }
    for (const rules of feeders.values()) rules.sort(compareByPriorityThenIdentity);
    for (const [name, rules] of feeders) {
      // Each id once, in contribution order (a Set keeps the first place: linear).
      const ids = [...new Set(rules.map((rule) => rule.id))];
      const existing = outputs.get(name);
      if (existing !== undefined) {
        // The value is dropped: an undetermined output has no `value` key.
        const rest: Record<string, unknown> = { ...existing };
        delete rest['value'];
        outputs.set(name, {
          ...(rest as unknown as DecisionOutput),
          // A pending rule is no contributor: it is in one list only.
          contributors: existing.contributors.filter((id) => !ids.includes(id)),
          status: 'undetermined',
          pending: ids,
        });
        continue;
      }
      const [first] = rules;
      if (first === undefined) continue;
      const declaration =
        named.get(name) ??
        (name === DEFAULT_OUTPUT
          ? DEFAULT_OUTPUT_DECLARATION
          : declarationOf(this.modelRegistry, first));
      outputs.set(name, {
        name,
        type: declaration.type,
        combine: declaration.combine,
        status: 'undetermined',
        contributors: [],
        pending: ids,
      });
    }
  }
}
