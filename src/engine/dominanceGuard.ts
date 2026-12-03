import type { Rule } from '../types/rule.js';
import type { SkippedRule } from '../types/result.js';
import { groupOf, ruleLabel } from '../utils/values.js';
import { compareByPriorityThenIdentity } from './resolveTie.js';
import { pendingRule } from './ruleOutcome.js';
import type { PendingRule } from './ruleOutcome.js';

export function guardDominants(
  rules: ReadonlyArray<Rule>,
  pending: ReadonlyArray<PendingRule>,
): { rules: Rule[]; pending: PendingRule[] } {
  const kept: Rule[] = [];
  const blocked: PendingRule[] = [];
  const members = pending
    .map((entry) => entry.rule)
    .filter((rule) => groupOf(rule) !== undefined)
    .sort(compareByPriorityThenIdentity);
  for (const rule of rules) {
    const group = groupOf(rule);
    const dominant =
      group === undefined
        ? undefined
        : members.find(
            (member) =>
              groupOf(member) === group && member !== rule && member.priority >= rule.priority,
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

export function releaseDominated(
  skipped: ReadonlyArray<SkippedRule>,
  executed: ReadonlyArray<PendingRule>,
): { skipped: SkippedRule[]; pending: PendingRule[] } {
  const members = executed
    .map((entry) => entry.rule)
    .filter((rule) => groupOf(rule) !== undefined)
    .sort(compareByPriorityThenIdentity);
  const kept: SkippedRule[] = [];
  const released: PendingRule[] = [];
  for (const skip of skipped) {
    const group = groupOf(skip.rule);
    const dominant =
      skip.reason !== 'DOMINATED' || group === undefined
        ? undefined
        : members.find(
            (member) =>
              groupOf(member) === group &&
              member !== skip.rule &&
              member.priority >= skip.rule.priority,
          );
    if (dominant === undefined) {
      kept.push(skip);
      continue;
    }
    const text = `${ruleLabel(dominant)} of dominance group ${String(group)} is pending`;
    released.push(
      pendingRule({
        rule: skip.rule,
        reason: 'PENDING_DOMINANT',
        detail: text,
        proofDetail: text,
        missing: [],
      }),
    );
  }
  return { skipped: kept, pending: released };
}
