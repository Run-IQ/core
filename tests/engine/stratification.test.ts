import { describe, expect, it } from 'vitest';
import { EXCEPTION_MODEL } from '@run-iq/spec';
import { PPEEngine } from '../../src/index.js';
import { makeInput, makeRule, StubModel, StubPlugin } from '../helpers.js';
import type { DSLEvaluator } from '../../src/types/dsl.js';

function cycleRules(dsl: string) {
  const condition = { dsl, value: true };
  const dominant = makeRule({
    id: 'dominant',
    model: 'm',
    priority: 200,
    dominanceGroup: 'g',
    condition,
  });
  const carrier = makeRule({
    id: 'carrier',
    model: EXCEPTION_MODEL,
    priority: 100,
    dominanceGroup: 'g',
    condition,
    exceptions: [{ kind: 'inhibit', targets: { ids: ['dominant'] } }],
  });
  return [dominant, carrier];
}

describe('stratification', () => {
  it('refuses a real dependency cycle before the first DSL call', async () => {
    let calls = 0;
    const dsl: DSLEvaluator = {
      dsl: 'test',
      version: '1.0.0',
      evaluate: () => {
        calls += 1;
        return true;
      },
      listVariables: () => [],
      capabilities: { exactDecimals: false },
    };
    const engine = new PPEEngine({
      plugins: [new StubPlugin('test', [new StubModel('m')])],
      dsls: [dsl],
      strict: false,
    });

    await expect(engine.evaluate(cycleRules('test'), makeInput())).rejects.toMatchObject({
      name: 'StratificationError',
      code: 'STRATIFICATION',
      kind: 'cycle',
      ruleIds: ['carrier@1'],
      outputs: [],
    });
    expect(calls).toBe(0);
  });

  it('refuses a loop of two carriers before the first DSL call', async () => {
    let calls = 0;
    const dsl: DSLEvaluator = {
      dsl: 'test',
      version: '1.0.0',
      evaluate: () => {
        calls += 1;
        return true;
      },
      listVariables: () => [],
      capabilities: { exactDecimals: false },
    };
    const a = makeRule({
      id: 'a',
      model: EXCEPTION_MODEL,
      priority: 100,
      dominanceGroup: 'g',
      exceptions: [{ kind: 'inhibit', targets: { ids: ['b'] } }],
    });
    const b = makeRule({
      id: 'b',
      model: EXCEPTION_MODEL,
      priority: 100,
      dominanceGroup: 'g',
      exceptions: [{ kind: 'inhibit', targets: { ids: ['a'] } }],
    });
    const engine = new PPEEngine({
      plugins: [new StubPlugin('test')],
      dsls: [dsl],
      strict: false,
    });

    await expect(engine.evaluate([a, b], makeInput())).rejects.toMatchObject({
      name: 'StratificationError',
      ruleIds: ['a@1', 'b@1'],
      outputs: [],
    });
    expect(calls).toBe(0);
  });

  it('does not refuse a cycle that includes a rule outside its date window', async () => {
    const active = makeRule({
      id: 'active',
      model: 'm',
      priority: 200,
      dominanceGroup: 'g',
    });
    const inactive = makeRule({
      id: 'inactive',
      model: EXCEPTION_MODEL,
      priority: 100,
      dominanceGroup: 'g',
      effectiveFrom: new Date('2030-01-01'),
      exceptions: [{ kind: 'inhibit', targets: { ids: ['active'] } }],
    });
    const engine = new PPEEngine({
      plugins: [new StubPlugin('test', [new StubModel('m')])],
      dsls: [],
      strict: false,
    });

    await expect(engine.evaluate([active, inactive], makeInput())).resolves.toMatchObject({
      skippedRules: [
        expect.objectContaining({
          reason: 'INACTIVE_DATE',
          rule: expect.objectContaining({ id: 'inactive' }),
        }),
      ],
    });
  });
});
