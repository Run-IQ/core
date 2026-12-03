import { groupOf } from '../utils/values.js';
import type { Rule } from '../types/rule.js';
import type { SkippedRule } from '../types/result.js';
import { compareByPriorityThenIdentity, resolveTie } from './resolveTie.js';

export class DominanceResolver {
  resolve(
    rules: ReadonlyArray<Rule>,
    mode: 'throw' | 'first',
  ): { kept: Rule[]; skipped: SkippedRule[] } {
    const kept: Rule[] = [];
    const skipped: SkippedRule[] = [];
    const groups = new Map<string, Rule[]>();

    for (const rule of rules) {
      if (groupOf(rule) === undefined) {
        kept.push(rule);
        continue;
      }
      const members = groups.get(groupOf(rule) as string) ?? [];
      members.push(rule);
      groups.set(groupOf(rule) as string, members);
    }

    const groupNames = [...groups.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const group of groupNames) {
      const members = groups.get(group) ?? [];
      const top = members.reduce((max, rule) => Math.max(max, rule.priority), -Infinity);
      const head = members.filter((rule) => rule.priority === top);
      const tie = resolveTie(head, mode);
      const winner = tie.winner;
      skipped.push(...tie.losers);
      kept.push(winner);
      for (const rule of members) {
        if (rule.priority < top) {
          const detail = `dominated by ${winner.id}@${winner.version} (priority ${winner.priority}) in group ${group}`;
          skipped.push({ rule, reason: 'DOMINATED', detail, proofDetail: detail });
        }
      }
    }

    kept.sort(compareByPriorityThenIdentity);
    skipped.sort((a, b) => compareByPriorityThenIdentity(a.rule, b.rule));
    return { kept, skipped };
  }
}
