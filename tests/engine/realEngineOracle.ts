import { EXCEPTION_MODEL } from '@run-iq/spec';
import type { Rule } from '../../src/types/rule.js';
import type { DSLEvaluator } from '../../src/types/dsl.js';
import type { CalculationModel } from '../../src/types/model.js';
import { PPEEngine } from '../../src/engine/PPEEngine.js';
import { makeInput, makeRule, StubPlugin } from '../helpers.js';
import { settle, staticCycle } from './settlementReference.js';
import type { ReferenceException, ReferenceRule } from './settlementReference.js';

/** Seeded sets run through the real engine and compared with the independent reference. */
export interface OracleReport {
  compared: number;
  loops: number;
  distinct: number;
  thrown: number;
  kinds: Record<string, number>;
  differences: string[];
  differing: Record<string, number>;
}

const reads: DSLEvaluator = {
  dsl: 'reads',
  version: '1.0.0',
  evaluate: () => true,
  listVariables: () => ['/absent'],
} as unknown as DSLEvaluator;

const model = {
  name: 'm',
  version: '1.0.0',
  validateParams: () => ({ valid: true }),
  calculate: () => 1,
  listVariables: () => [],
} as unknown as CalculationModel;

function toRule(rule: ReferenceRule): Rule {
  const carrier = rule.exc.length > 0;
  return makeRule({
    id: rule.id,
    model: carrier ? EXCEPTION_MODEL : 'm',
    priority: rule.prio,
    ...(carrier ? {} : { output: rule.out }),
    ...(rule.group === undefined ? {} : { dominanceGroup: rule.group }),
    ...(rule.cond === 'u' ? { condition: { dsl: 'reads', value: {} } } : {}),
    ...(carrier
      ? {
          exceptions: rule.exc.map((e) =>
            e.kind === 'sc'
              ? { kind: 'shortCircuit' as const, output: e.out, value: e.v }
              : e.kind === 'inhibit'
                ? { kind: 'inhibit' as const, targets: { ids: e.t } }
                : { kind: 'substitute' as const, targets: { ids: e.t }, params: { amount: e.v } },
          ),
        }
      : {}),
  } as never);
}

export async function runEngineOracle(seedStart: number, count: number): Promise<OracleReport> {
  let seed = seedStart;
  const rnd = (n: number): number => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((seed / 4_294_967_296) * n);
  };
  const pick = <T>(list: readonly T[]): T => list[rnd(list.length)] as T;
  const engineOf = (onConflict: 'first' | 'throw'): PPEEngine =>
    new PPEEngine({
      plugins: [new StubPlugin('oracle', [model])],
      dsls: [reads],
      dryRun: true,
      strict: false,
      onConflict,
    });
  const engines = { first: engineOf('first'), throw: engineOf('throw') };
  const seen = new Set<string>();
  const report: OracleReport = {
    compared: 0,
    loops: 0,
    distinct: 0,
    thrown: 0,
    kinds: {},
    differences: [],
    differing: {},
  };
  for (let set = 0; set < count; set += 1) {
    const ids = 'ABCDEF'.slice(0, 2 + rnd(5)).split('');
    const rules: ReferenceRule[] = ids.map((id) => ({
      id,
      prio: 10 + rnd(4),
      ...(rnd(3) === 0 ? { group: pick(['g', 'h']) } : {}),
      out: pick(['x', 'y']),
      cond: pick([true, true, 'u'] as const),
      exc: [],
    }));
    for (const rule of rules) {
      while (rnd(5) < 2) {
        const roll = rnd(5);
        const t = ids.filter((id) => id !== rule.id && rnd(3) === 0);
        const exception: ReferenceException =
          roll === 0
            ? { kind: 'sc', out: pick(['x', 'y']), v: rnd(2) }
            : { kind: roll < 4 ? 'inhibit' : 'sub', t: t.length > 0 ? t : ['nobody'], v: rnd(2) };
        rule.exc.push(exception);
      }
      // an exception rule feeds no output
      if (rule.exc.length > 0) rule.out = `none-${rule.id}`;
    }
    // the outputs are always declared by a rule in play
    for (const out of ['x', 'y']) rules.push({ id: `z${out}`, prio: 1, out, cond: true, exc: [] });
    if (staticCycle(rules)) {
      report.loops += 1;
      continue;
    }
    seen.add(JSON.stringify(rules));
    const expected = settle(rules);
    const mode = set % 2 === 0 ? 'first' : 'throw';
    const conflict = [...expected.base.values()].some((state) => state.why === 'RULE_CONFLICT');
    const problems: string[] = [];
    const note = (kind: string, text: string): void => {
      problems.push(`${kind}: ${text}`);
      report.differing[kind] = (report.differing[kind] ?? 0) + 1;
    };
    report.compared += 1;
    try {
      const result = (await engines[mode].evaluate(
        rules.map(toRule),
        makeInput({ requestId: `oracle-${set}`, data: {} }),
      )) as unknown as {
        appliedRules: { id: string }[];
        skippedRules: { rule: { id: string }; reason: string }[];
        pendingRules: {
          rule: { id: string };
          reason: string;
          fired?: boolean;
          carrier?: { ruleId: string };
        }[];
        outputs: Record<string, { status: string }>;
      };
      if (mode === 'throw' && conflict) note('did not throw', '');
      for (const rule of rules) {
        const state = expected.st.get(rule) as { s: string; why?: string; by?: ReferenceRule };
        const key = `${state.s} ${state.why ?? ''}`.trim();
        report.kinds[key] = (report.kinds[key] ?? 0) + 1;
        const applied = result.appliedRules.some((entry) => entry.id === rule.id);
        const skipped = result.skippedRules.filter((entry) => entry.rule.id === rule.id);
        const pending = result.pendingRules.filter((entry) => entry.rule.id === rule.id);
        const lists = (applied ? 1 : 0) + skipped.length + pending.length;
        const got = applied
          ? 'live'
          : skipped.length > 0
            ? `out ${skipped[0]?.reason}`
            : pending.length > 0
              ? `pending ${pending[0]?.reason}`
              : 'nowhere';
        if (lists !== 1) note('lists', `${rule.id} is in ${lists} lists`);
        if (got !== key) note('state', `${rule.id} expected ${key}, got ${got}`);
        const fired = expected.fire.get(rule) === 1;
        if (pending.length > 0 && rule.exc.length > 0 && pending[0]?.fired !== fired)
          note('fired', `${rule.id} expected ${fired}, got ${String(pending[0]?.fired)}`);
        if (pending[0]?.reason === 'PENDING_CARRIER' && pending[0].carrier === undefined)
          note('carrier', `${rule.id} names no carrier`);
      }
      for (const name of ['x', 'y']) {
        const want = expected.outs[name]?.status === 'undetermined';
        const got = result.outputs[name]?.status === 'undetermined';
        if (want !== got) note('output', `${name} expected undetermined ${want}, got ${got}`);
      }
    } catch (error) {
      report.thrown += 1;
      const name = (error as Error).name;
      if (mode !== 'throw' || !conflict)
        note('throws', `${mode} ${name} ${(error as Error).message}`);
      else if (!/^(RuleConflictError|ExceptionPrecedenceError)$/.test(name)) note('error', name);
    }
    if (problems.length > 0 && report.differences.length < 400) {
      report.differences.push(`${mode} ${problems.join(' | ')} :: ${JSON.stringify(rules)}`);
    }
  }
  report.distinct = seen.size;
  return report;
}
