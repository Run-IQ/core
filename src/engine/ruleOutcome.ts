import type { JsonPointer } from '@run-iq/spec';
import type { Rule } from '../types/rule.js';
import { serializedLength } from '../utils/weight.js';

/**
 * What a rule is at the end of an evaluation (9M1, R1): applied (its computation or short-circuit
 * took effect), skipped (known not to apply, with a `SkipReason`) or pending (the engine does not
 * know whether, or with what value, the rule applies). Every rule ends in exactly one state.
 */
export type RuleState = 'applied' | 'skipped' | 'pending';

/**
 * Why a rule is pending (D-8). The engine writes `UNDETERMINED` and `ERROR`, plus settlement's
 * `PENDING_CARRIER` and `PENDING_DOMINANT`; `AMBIGUOUS_ORDER` is declared and never written (9R2).
 */
export type PendingReason =
  'UNDETERMINED' | 'ERROR' | 'AMBIGUOUS_ORDER' | 'PENDING_CARRIER' | 'PENDING_DOMINANT';

/**
 * A rule whose decision is not known. `detail` is the raw message, useful for debugging; for a
 * pending `ERROR` it starts with its cause (`<CAUSE>: <message>`, one of spec's `ERROR_CAUSES`).
 * `proofDetail` is the engine's own template (D-40): built from labels, names, pointers and codes
 * only, never from an input value or from text a plugin produced. `missing` lists, sorted without
 * duplicates, the facts the decision lacks (`[]` for an `ERROR`). The entry, its `missing` and its
 * `rule` are frozen. (`subject` and `stratum` come with 9R1 and 9N.)
 */
export interface PendingRule {
  readonly rule: Rule;
  readonly reason: PendingReason;
  readonly detail: string;
  readonly proofDetail: string;
  readonly missing: readonly JsonPointer[];
  /** Whether a carrier's exceptions fired even though its own computation is pending. */
  readonly fired?: boolean;
  /** The pending carrier that holds this rule, when the reason is PENDING_CARRIER. */
  readonly carrier?: { readonly ruleId: string; readonly version: number };
  /** The outputs named by a pending carrier that did not fire. */
  readonly shortCircuits?: readonly string[];
}

/**
 * The exact serialized length of the engine's own text of the outcomes (R47): the `proofDetail` of
 * every skip and of every pending rule, and the pointers a pending rule lacks. A lower bound of the
 * record, known before anything is cloned. (The raw `detail` of a rule that plugin code produced
 * is weighed against the joint budget where it is made.)
 */
export function charsOfOutcomes(
  skipped: ReadonlyArray<{ readonly proofDetail: string }>,
  pending: ReadonlyArray<PendingRule>,
): number {
  let chars = 0;
  for (const skip of skipped) chars += serializedLength(skip.proofDetail);
  for (const rule of pending) {
    chars += serializedLength(rule.proofDetail);
    for (const pointer of rule.missing) chars += serializedLength(pointer);
  }
  return chars;
}

/** What the engine weighs of a result's outcomes before the record is serialized (R47). */
export function charsOfResultOutcomes(result: {
  readonly skippedRules: ReadonlyArray<{ readonly proofDetail: string }>;
  readonly pendingRules: ReadonlyArray<PendingRule>;
}): number {
  return charsOfOutcomes(result.skippedRules, result.pendingRules);
}

/** A pending rule as the decision holds it: the entry and its `missing` are frozen (R3). */
export function pendingRule(fields: {
  readonly rule: Rule;
  readonly reason: PendingReason;
  readonly detail: string;
  readonly proofDetail: string;
  readonly missing: readonly JsonPointer[];
  readonly fired?: boolean;
  readonly carrier?: { readonly ruleId: string; readonly version: number };
  readonly shortCircuits?: readonly string[];
}): PendingRule {
  return Object.freeze({
    rule: fields.rule,
    reason: fields.reason,
    detail: fields.detail,
    proofDetail: fields.proofDetail,
    missing: Object.freeze([...fields.missing]),
    ...(fields.fired === undefined ? {} : { fired: fields.fired }),
    ...(fields.carrier === undefined ? {} : { carrier: Object.freeze({ ...fields.carrier }) }),
    ...(fields.shortCircuits === undefined
      ? {}
      : { shortCircuits: Object.freeze([...fields.shortCircuits]) }),
  });
}
