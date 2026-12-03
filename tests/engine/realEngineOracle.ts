import { expect } from 'vitest';
import { EXCEPTION_MODEL } from '@run-iq/spec';
import type { CalculationModel, ValidationResult } from '../../src/types/model.js';
import type { Rule } from '../../src/types/rule.js';
import { PPEEngine } from '../../src/engine/PPEEngine.js';
import { settle } from '../../src/engine/settlement.js';
import { makeInput, makeRule, StubPlugin } from '../helpers.js';

class OracleModel implements CalculationModel {
  readonly name = 'oracle';
  readonly version = '1.0.0';

  validateParams(_params: unknown): ValidationResult {
    return { valid: true };
  }

  calculate(_input: Record<string, unknown>, rule: Readonly<Rule>): number {
    return typeof rule.params === 'object' && rule.params !== null && 'amount' in rule.params
      ? Number((rule.params as { amount?: unknown }).amount)
      : 1;
  }
}

function generatedRules(index: number): Rule[] {
  const substituteValue = index % 2;
  const targetLocal = makeRule({
    id: 'target-local',
    model: 'oracle',
    priority: 100,
    tags: ['target'],
    params: { amount: 1 },
  });
  const targetPack = makeRule({
    id: 'target-pack',
    model: 'oracle',
    priority: 110,
    ruleSet: 'pack',
    tags: ['target'],
    params: { amount: 2 },
  });
  const exceptionTarget = makeRule({
    id: 'exception-target',
    model: EXCEPTION_MODEL,
    priority: 80,
    exceptions: [{ kind: 'inhibit', targets: { ids: ['nobody'] } }],
  } as never);
  const carriers: Rule[] = [
    makeRule({
      id: 'sub-a',
      model: EXCEPTION_MODEL,
      priority: 200,
      exceptions: [
        {
          kind: 'substitute',
          targets: { ids: ['target-local'] },
          params: { amount: substituteValue },
        },
        {
          kind: 'substitute',
          targets: { ids: ['target-local'] },
          params: { amount: substituteValue },
        },
        { kind: 'substitute', targets: { ids: ['exception-target'] }, params: { amount: 4 } },
      ],
    } as never),
    makeRule({
      id: 'sub-b',
      model: EXCEPTION_MODEL,
      priority: 200,
      ruleSet: 'pack',
      exceptions: [
        {
          kind: 'substitute',
          targets: { tags: ['target'], ruleSets: ['pack'] },
          params: { amount: substituteValue },
        },
      ],
    } as never),
    makeRule({
      id: 'sub-c',
      model: EXCEPTION_MODEL,
      priority: 200,
      exceptions: [
        {
          kind: 'substitute',
          targets: { ids: ['target-local'] },
          params: { amount: substituteValue },
        },
      ],
    } as never),
    makeRule({
      id: 'short-circuit',
      model: EXCEPTION_MODEL,
      priority: 3000,
      exceptions: [{ kind: 'shortCircuit', output: 'value', value: index % 3 }],
    } as never),
    makeRule({
      id: 'discount',
      model: EXCEPTION_MODEL,
      priority: 10,
      dominanceGroup: 'discounts',
      exceptions: [{ kind: 'inhibit', targets: { ids: ['target-local'] } }],
    } as never),
  ];
  const rules = [
    targetLocal,
    targetPack,
    exceptionTarget,
    ...carriers,
    makeRule({ id: 'discount-head', model: 'oracle', priority: 1000, dominanceGroup: 'discounts' }),
  ];
  if (index % 11 === 0) {
    rules.push(
      makeRule({
        id: 'tie-a',
        model: EXCEPTION_MODEL,
        priority: 5000,
        exceptions: [{ kind: 'shortCircuit', output: 'value', value: 7 }],
      } as never),
      makeRule({
        id: 'tie-b',
        model: EXCEPTION_MODEL,
        priority: 5000,
        exceptions: [{ kind: 'shortCircuit', output: 'value', value: 8 }],
      } as never),
    );
  }
  if (index % 13 === 0) {
    rules.push(
      makeRule({
        id: 'precedence-head',
        model: EXCEPTION_MODEL,
        priority: 4000,
        exceptions: [{ kind: 'shortCircuit', output: 'value', value: 9 }],
      } as never),
      makeRule({
        id: 'precedence-loser',
        model: EXCEPTION_MODEL,
        priority: 1000,
        exceptions: [{ kind: 'inhibit', targets: { ids: ['precedence-head'] } }],
      } as never),
    );
  }
  return rules;
}

export async function runRealEngineOracle(iterations: number): Promise<void> {
  const models = [new OracleModel()];
  const engines = {
    first: new PPEEngine({
      plugins: [new StubPlugin('oracle-plugin', models)],
      dsls: [],
      dryRun: true,
      onConflict: 'first',
    }),
    throw: new PPEEngine({
      plugins: [new StubPlugin('oracle-plugin', [new OracleModel()])],
      dsls: [],
      dryRun: true,
      onConflict: 'throw',
    }),
  };

  for (let index = 0; index < iterations; index += 1) {
    const rules = generatedRules(index);
    const expected = settle(rules.map((rule) => ({ rule, c: 1 as const })));
    const mode = index % 2 === 0 ? 'first' : 'throw';
    const engine = engines[mode];
    const input = makeInput({ requestId: `real-engine-oracle-${mode}-${index}` });
    const certainConflict = [...expected.states.values()].some(
      (state) => state.reason === 'RULE_CONFLICT',
    );

    if (mode === 'throw' && certainConflict) {
      await expect(engine.evaluate(rules, input)).rejects.toMatchObject({
        name: expect.stringMatching(/(Conflict|Precedence)Error$/),
      });
      continue;
    }

    const result = await engine.evaluate(rules, input);
    const applied = new Set(result.appliedRules.map((rule) => rule.id));
    const skipped = new Map(result.skippedRules.map((entry) => [entry.rule.id, entry]));
    for (const rule of rules) {
      const state = expected.states.get(rule);
      if (state === undefined || rule.model !== EXCEPTION_MODEL) continue;
      if (expected.fire.get(rule) === 1) expect(applied.has(rule.id)).toBe(true);
      else expect(applied.has(rule.id)).toBe(false);
      if (state.state === 'out') {
        const entry = skipped.get(rule.id);
        expect(entry, `${rule.id} was neither applied nor skipped`).toBeDefined();
        if (state.winner !== undefined) expect(entry?.detail).toContain(`${state.winner.id}@1`);
      }
    }
    const diagnostic = result.diagnostics.find((entry) =>
      entry.message.includes('exception-target'),
    );
    const substituteFired =
      expected.fire.get(rules.find((rule) => rule.id === 'sub-a') as Rule) === 1;
    expect(diagnostic !== undefined).toBe(substituteFired);
  }
}
