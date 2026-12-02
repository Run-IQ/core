import { clip } from '../utils/frozenCopy.js';
import { isSpecError } from '../utils/brand.js';
import { refusalsOf } from '../engine/pluginBoundary.js';
import { askValidateParams, defaultCrossing } from '../engine/pluginBoundary.js';
import type { Crossing } from '../engine/pluginBoundary.js';
import { EXCEPTION_MODEL, verifyRuleChecksum } from '@run-iq/spec';
import type { Rule } from '../types/rule.js';
import type { SkippedRule } from '../types/result.js';
import { pendingRule } from '../engine/ruleOutcome.js';
import type { PendingRule } from '../engine/ruleOutcome.js';
import type { ModelRegistry } from '../registry/ModelRegistry.js';
import { ValidationError } from '../errors/ValidationError.js';
import { UnexpectedEngineError } from '../errors/UnexpectedEngineError.js';
import { ruleLabel } from '../utils/values.js';
import { handleThrown } from '../utils/reflect.js';

export interface RuleValidationResult {
  readonly valid: readonly Rule[];
  /** A rule that cannot be checked in `skip` mode, or whose fault is the rule's own (I1): pending. */
  readonly pending: readonly PendingRule[];
  /**
   * The rules whose params a registered model refused, or whose `validateParams` broke its
   * contract, by `id@version` (R18). They stay valid: the fault is an after-condition cause, held
   * against the rule only if its condition holds.
   */
  readonly paramsFaults: ReadonlyMap<string, ParamsFault>;
  /** For a rule a hook added only: any fault, in either mode, with its text. */
  readonly refused: ReadonlyArray<{ readonly rule: Rule; readonly detail: string }>;
}

/** Why a model's params check failed: its cause and the texts of the pending rule it becomes. */
export interface ParamsFault {
  readonly cause: 'INVALID_PARAMS' | 'MODEL_ERROR';
  readonly detail: string;
  readonly proofDetail: string;
}

/** What one check says of one rule. */
type Check =
  | { readonly kind: 'ok' }
  | { readonly kind: 'pending'; readonly detail: string; readonly proofDetail: string }
  | { readonly kind: 'refuse'; readonly detail: string; readonly reasons: readonly string[] }
  | { readonly kind: 'params'; readonly fault: ParamsFault };

/** An output name as D-4 writes it: no leading `$`, no `.`, at most one `:`. */
function isOutputName(name: unknown): boolean {
  if (typeof name !== 'string' || name === '') return false;
  if (name.startsWith('$') || name.includes('.')) return false;
  return name.split(':').length <= 2;
}

/**
 * Checks each rule's integrity (`verifyRuleChecksum` of `@run-iq/spec`) and its params.
 *
 * - an unreadable `output` is refused with `ValidationError`, whatever the mode (D-8);
 * - checksum mismatch, a rule that was not plain when it was read, a rule whose checksum cannot
 *   be computed (`SpecError`): with `onChecksumMismatch: 'throw'` (the default) the evaluation is
 *   refused with `ValidationError`, naming the slot and the label; with `'skip'` the rule is
 *   pending `ERROR` (`CHECKSUM_MISMATCH`, `INVALID_RULE`);
 * - params refused by a registered model: `INVALID_PARAMS`, with `detail` naming the rule, the
 *   model and the model's errors (still an exclusion until sub-PR 3).
 *
 * The params of an `EXCEPTION_MODEL` rule are never validated: that model computes nothing, and
 * no plugin model registered under its name speaks for it.
 */
/** The places of the rule the refusals name (the text before the first space of each), without duplicates. */
function pointersOf(refusals: readonly string[]): string {
  return [...new Set(refusals.map((refusal) => clip(refusal.split(' ')[0] ?? '')))].join(', ');
}

export class RuleValidator {
  constructor(
    private readonly modelRegistry: ModelRegistry,
    private readonly onChecksumMismatch: 'throw' | 'skip' = 'throw',
    private readonly crossing: Crossing = defaultCrossing(),
  ) {}

  /**
   * True when the rule's model is registered (or is the exception model); a rule a hook adds must
   * be one whose model was known before the evaluation began.
   */
  knowsModel(rule: Rule): boolean {
    return rule.model === EXCEPTION_MODEL || this.modelRegistry.has(rule.model);
  }

  /** `pointers` is false for a rule a hook added: it is checked strictly, in either mode. */
  validate(rules: ReadonlyArray<Rule>, pointers = true): RuleValidationResult {
    const valid: Rule[] = [];
    const pending: PendingRule[] = [];
    const paramsFaults = new Map<string, ParamsFault>();
    const refused: Array<{ rule: Rule; detail: string }> = [];

    for (const [slot, rule] of rules.entries()) {
      const check = this.checkRule(rule, pointers ? `rules/${slot}` : undefined);
      if (check.kind === 'ok') valid.push(rule);
      else if (check.kind === 'params') {
        // A rule a hook added is held to its params at once; a given rule carries the fault.
        if (!pointers) refused.push({ rule, detail: check.fault.detail });
        else {
          valid.push(rule);
          paramsFaults.set(ruleLabel(rule), check.fault);
        }
      } else if (!pointers) refused.push({ rule, detail: check.detail });
      else if (check.kind === 'refuse') throw new ValidationError(check.detail, [...check.reasons]);
      else {
        pending.push(
          pendingRule({
            rule,
            reason: 'ERROR',
            detail: check.detail,
            proofDetail: check.proofDetail,
            missing: [],
          }),
        );
      }
    }

    return { valid, pending, paramsFaults, refused };
  }

  /**
   * A fault found while the integrity of a given rule is checked: in `throw` mode the evaluation is
   * refused (the slot and the label named), in `skip` mode the rule is pending.
   */
  private integrity(
    slot: string | undefined,
    rule: Rule,
    cause: 'CHECKSUM_MISMATCH' | 'INVALID_RULE',
    detail: string,
    reasons: readonly string[],
    proof: string,
  ): Check {
    const where = slot === undefined ? '' : `${slot} `;
    if (this.onChecksumMismatch === 'throw' || slot === undefined) {
      return {
        kind: 'refuse',
        detail,
        reasons: reasons.map((reason) => `${where}${ruleLabel(rule)}: ${reason}`),
      };
    }
    return {
      kind: 'pending',
      // A checksum that differs says so in its own words (R15); an invalid rule keeps the text of 9L.
      detail: `${cause}: ${cause === 'CHECKSUM_MISMATCH' ? proof : detail}`,
      proofDetail: `${cause}: ${proof}`,
    };
  }

  private checkRule(rule: Rule, slot?: string): Check {
    const label = ruleLabel(rule);
    // 0. An output the engine cannot read: no output can be marked for it, so the evaluation is
    // refused in both modes, before the checksum is looked at (D-8).
    if (Object.hasOwn(rule, 'output') && rule.output !== undefined && !isOutputName(rule.output)) {
      const reason = `${slot === undefined ? '' : `${slot} `}${label} /output: not a valid output name`;
      return {
        kind: 'refuse',
        detail: `Invalid rule ${label}: /output is not a valid output name`,
        reasons: [reason],
      };
    }

    // 1. An object inside the rule was not plain when it was read: what stands in the copy is a
    // string, never an object the caller made up.
    const refusals = refusalsOf(rule);
    if (refusals !== undefined) {
      return this.integrity(
        slot,
        rule,
        'INVALID_RULE',
        `Invalid rule ${label}: ${refusals.join('; ')}`,
        refusals,
        // The rule's label only: the pointers of the refusals can quote a plugin's keys.
        `rule ${label} is malformed at ${pointersOf(refusals)}`,
      );
    }

    // 2. Verify checksum (full rule integrity)
    let intact: boolean;
    try {
      intact = verifyRuleChecksum(rule);
    } catch (error) {
      handleThrown(error);
      if (!isSpecError(error)) throw error;
      const detail = `Invalid rule ${label}: ${error.message}`;
      return this.integrity(
        slot,
        rule,
        'INVALID_RULE',
        detail,
        [error.message],
        `rule ${label} is malformed (${error.code})`,
      );
    }

    if (!intact) {
      return this.integrity(
        slot,
        rule,
        'CHECKSUM_MISMATCH',
        `Checksum mismatch for rule ${label}`,
        ['checksum does not match its content'],
        `checksum of ${label} does not match its content`,
      );
    }

    // 3. Validate params via model (if registered)
    // Note: unregistered models are allowed here — plugins may handle them
    // in beforeEvaluate (e.g., meta-rules). ExecutionPipeline will skip them.
    if (rule.model !== EXCEPTION_MODEL && this.modelRegistry.has(rule.model)) {
      const model = this.modelRegistry.get(rule.model);
      // The result crosses the boundary once, through the one reader (see `askValidateParams`).
      const verdict = askValidateParams(
        model,
        rule.params,
        this.crossing,
        UnexpectedEngineError.foreign,
      );
      if (verdict.kind === 'error') {
        return {
          kind: 'params',
          fault: {
            cause: 'MODEL_ERROR',
            detail: `MODEL_ERROR: ${verdict.detail}`,
            proofDetail: `MODEL_ERROR: model ${rule.model} of ${label} broke its contract in validateParams`,
          },
        };
      }
      if (verdict.kind === 'invalid') {
        const errors = verdict.errors === '' ? 'the model gave no error' : verdict.errors;
        const detail = `Invalid params for rule ${label} (model ${rule.model}): ${errors}`;
        return {
          kind: 'params',
          fault: {
            cause: 'INVALID_PARAMS',
            detail: `INVALID_PARAMS: ${detail}`,
            proofDetail: `INVALID_PARAMS: model ${rule.model} refused the params of ${label}`,
          },
        };
      }
    }

    return { kind: 'ok' };
  }
}
