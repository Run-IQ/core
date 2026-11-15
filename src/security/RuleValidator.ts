import { clip } from '../utils/frozenCopy.js';
import { isSpecError } from '../utils/brand.js';
import { refusalsOf } from '../engine/pluginBoundary.js';
import { askValidateParams, defaultCrossing } from '../engine/pluginBoundary.js';
import type { Crossing } from '../engine/pluginBoundary.js';
import { EXCEPTION_MODEL, verifyRuleChecksum } from '@run-iq/spec';
import type { Rule } from '../types/rule.js';
import type { SkippedRule } from '../types/result.js';
import type { ModelRegistry } from '../registry/ModelRegistry.js';
import { ValidationError } from '../errors/ValidationError.js';
import { UnexpectedEngineError } from '../errors/UnexpectedEngineError.js';
import { ruleLabel } from '../utils/values.js';
import { ChecksumMismatchError } from '../errors/ChecksumMismatchError.js';
import { handleThrown } from '../utils/reflect.js';

export interface RuleValidationResult {
  readonly valid: readonly Rule[];
  readonly invalid: readonly SkippedRule[];
}

/**
 * Checks each rule's integrity (`verifyRuleChecksum` of `@run-iq/spec`) and its params.
 *
 * - checksum mismatch: `CHECKSUM_MISMATCH`, with `detail` naming the rule;
 * - malformed rule, whose checksum cannot be computed (`SpecError`, e.g. an invalid date, a
 *   non-integer version, or an `EXCEPTION_MODEL` rule without exceptions): `INVALID_RULE`, with
 *   `detail` naming the rule (`id@version`) and the `SpecError` message;
 * - params refused by a registered model: `INVALID_PARAMS`, with `detail` naming the rule, the
 *   model and the model's errors.
 *
 * The params of an `EXCEPTION_MODEL` rule are never validated: that model computes nothing, and
 * no plugin model registered under its name speaks for it.
 *
 * With `onChecksumMismatch: 'throw'`, the first two throw instead of skipping the rule.
 */
/** The places of the rule the refusals name (the text before the first space of each), without duplicates. */
function pointersOf(refusals: readonly string[]): string {
  return [...new Set(refusals.map((refusal) => clip(refusal.split(' ')[0] ?? '')))].join(', ');
}

export class RuleValidator {
  constructor(
    private readonly modelRegistry: ModelRegistry,
    private readonly onChecksumMismatch: 'throw' | 'skip' = 'skip',
    private readonly crossing: Crossing = defaultCrossing(),
  ) {}

  /**
   * True when the rule's model is one the evaluation can run: registered when the evaluation
   * began, or the exception model. Used for the rules a hook adds.
   */
  knowsModel(rule: Rule): boolean {
    return rule.model === EXCEPTION_MODEL || this.modelRegistry.has(rule.model);
  }

  /** `pointers` is false for a rule a hook added: its place is not one of the caller's rules. */
  validate(rules: ReadonlyArray<Rule>, pointers = true): RuleValidationResult {
    const valid: Rule[] = [];
    const invalid: SkippedRule[] = [];

    for (const [slot, rule] of rules.entries()) {
      const skipped = this.checkRule(rule, pointers ? `/rules/${slot}` : undefined);
      if (skipped) {
        invalid.push(skipped);
      } else {
        valid.push(rule);
      }
    }

    return { valid, invalid };
  }

  private checkRule(rule: Rule, pointer?: string): SkippedRule | null {
    // 0. An object inside the rule was not plain when it was read: the rule is excluded for it,
    // naming where. What stands in the copy is a string, never an object the caller made up.
    const refusals = refusalsOf(rule);
    if (refusals !== undefined) {
      return {
        rule,
        reason: 'INVALID_RULE',
        detail: `Invalid rule ${ruleLabel(rule)}: ${refusals.join('; ')}`,
        // The rule's label only: the pointers of the refusals can quote a plugin's keys.
        proofDetail: `INVALID_RULE: rule ${ruleLabel(rule)} is malformed at ${pointersOf(refusals)}`,
      };
    }

    // 1. Verify checksum (full rule integrity)
    let intact: boolean;
    try {
      intact = verifyRuleChecksum(rule);
    } catch (error) {
      handleThrown(error);
      if (!isSpecError(error)) throw error;
      const detail = `Invalid rule ${String(rule.id)}@${String(rule.version)}: ${error.message}`;
      if (this.onChecksumMismatch === 'throw') {
        throw new ValidationError(detail, [detail]);
      }
      return {
        rule,
        reason: 'INVALID_RULE',
        detail,
        proofDetail: `INVALID_RULE: rule ${String(rule.id)}@${String(rule.version)} is malformed (${error.code})`,
      };
    }

    if (!intact) {
      if (this.onChecksumMismatch === 'throw') {
        throw new ChecksumMismatchError(ruleLabel(rule), pointer);
      }
      return {
        rule,
        reason: 'CHECKSUM_MISMATCH',
        detail: `Checksum mismatch for rule ${ruleLabel(rule)}`,
        proofDetail: `CHECKSUM_MISMATCH: the checksum of ${ruleLabel(rule)} does not match its content`,
      };
    }

    // 2. Validate params via model (if registered)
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
          rule,
          reason: 'MODEL_ERROR',
          detail: verdict.detail,
          proofDetail: `MODEL_ERROR: model ${rule.model} of ${ruleLabel(rule)} broke its contract in validateParams`,
        };
      }
      if (verdict.kind === 'invalid') {
        const errors = verdict.errors === '' ? 'the model gave no error' : verdict.errors;
        const detail = `Invalid params for rule ${ruleLabel(rule)} (model ${rule.model}): ${errors}`;
        return {
          rule,
          reason: 'INVALID_PARAMS',
          detail,
          proofDetail: `INVALID_PARAMS: model ${rule.model} refused the params of ${ruleLabel(rule)}`,
        };
      }
    }

    return null;
  }
}
