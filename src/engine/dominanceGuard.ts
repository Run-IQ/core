import type { Rule } from '../types/rule.js';
import { ruleLabel } from '../utils/values.js';
import { compareByPriorityThenIdentity } from './resolveTie.js';
import { pendingRule } from './ruleOutcome.js';
import type { PendingRule } from './ruleOutcome.js';

/**
 * The interim guard for dominants (R32, OPEN-5): a rule of a dominance group with a pending member
 * of strictly higher or equal priority is pending `PENDING_DOMINANT`, instead of being dominated by
 * a lower rule or dominating: while it is unknown whether the pending member is in force, nothing
 * below it is decided. The first such member in priority order is the one the text names. One
 * level only; 9M2 replaces this wholesale (propagation, cycles).
 */
export function guardDominants(
  rules: ReadonlyArray<Rule>,
  pending: ReadonlyArray<PendingRule>,
): { rules: Rule[]; pending: PendingRule[] } {
  const kept: Rule[] = [];
  const blocked: PendingRule[] = [];
  const members = pending
    .map((entry) => entry.rule)
    .filter((rule) => rule.dominanceGroup !== undefined)
    .sort(compareByPriorityThenIdentity);
  for (const rule of rules) {
    const group = rule.dominanceGroup;
    const dominant =
      group === undefined
        ? undefined
        : members.find(
            (member) =>
              member.dominanceGroup === group &&
              member !== rule &&
              member.priority >= rule.priority,
          );
    if (dominant === undefined) {
      kept.push(rule);
      continue;
    }
    const text = `${ruleLabel(dominant)} of dominance group ${String(group)} is pending`;
    blocked.push(
      pendingRule({
        rule,
        reason: 'PENDING_DOMINANT',
        detail: text,
        proofDetail: text,
        missing: [],
      }),
    );
  }
  return { rules: kept, pending: blocked };
}
