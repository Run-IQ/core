import { describe, it, expect } from 'vitest';
import type { OutputDeclaration } from '@run-iq/spec';
import { DEFAULT_LIMITS } from '../../src/limits.js';
import { ExecutionPipeline } from '../../src/engine/ExecutionPipeline.js';
import type { ShortCircuit } from '../../src/engine/ExceptionProcessor.js';
import { TraceBuilder } from '../../src/engine/TraceBuilder.js';
import { ModelRegistry } from '../../src/registry/ModelRegistry.js';
import { RuleValidator } from '../../src/security/RuleValidator.js';
import type { CalculationModel, ValidationResult } from '../../src/types/model.js';
import type { Rule } from '../../src/types/rule.js';
import { makeRule, makeInput } from '../helpers.js';

// R44, one exact assertion per row written by the engine: the proofDetail holds labels, model
// names and limit names only, never a value or text a plugin produced.

const NONE: ReadonlyMap<string, ShortCircuit> = new Map();
const SECRET = 'Zx9-secret-value';

describe('proofDetail of a model that breaks its contract (execution)', () => {
  const run = (model: CalculationModel, limits = DEFAULT_LIMITS) => {
    const registry = new ModelRegistry();
    registry.register(model);
    return new ExecutionPipeline(registry, 'throw', limits).execute(
      [
        makeRule({
          id: 'r',
          model: model.name,
          params: { x: SECRET },
          ...(model.output === undefined ? {} : { output: 'o' }),
        }),
      ],
      makeInput(),
      new TraceBuilder(),
      NONE,
      1,
    );
  };

  it('a write into the arguments: the model and the rule, never the pointer', () => {
    const result = run({
      name: 'w',
      version: '1.0.0',
      validateParams: (): ValidationResult => ({ valid: true }),
      calculate: (_i, _r, params) => {
        (params as Record<string, unknown>)['x'] = 1;
        return 1;
      },
    });
    expect(result.skipped).toHaveLength(0);
    expect(result.pending).toHaveLength(1);
    expect(result.pending[0]?.reason).toBe('ERROR');
    expect(result.pending[0]?.detail).toMatch(/^MODEL_ERROR: wrote to its input: /);
    expect(result.pending[0]?.proofDetail).toBe('MODEL_ERROR: model w of r@1 wrote to its input');
  });

  it('an output past a size limit names the limit', () => {
    const declaration: OutputDeclaration = { type: 'object', combine: 'highestPriority' };
    const result = run(
      {
        name: 'big',
        version: '1.0.0',
        output: declaration,
        validateParams: (): ValidationResult => ({ valid: true }),
        calculate: () => ({ list: Array.from({ length: 50 }, () => SECRET) }),
      } as unknown as CalculationModel,
      { ...DEFAULT_LIMITS, maxRuleLeaves: 10 },
    );
    expect(result.skipped).toHaveLength(0);
    expect(result.pending[0]?.reason).toBe('ERROR');
    expect(result.pending[0]?.detail).toMatch(/^MODEL_ERROR: /);
    expect(result.pending[0]?.proofDetail).toBe(
      'MODEL_ERROR: model big of r@1 returned an output past maxRuleLeaves',
    );
    expect(result.pending[0]?.proofDetail).not.toContain(SECRET);
  });
});

describe('proofDetail of validateParams at validation', () => {
  const validate = (model: CalculationModel): ReturnType<RuleValidator['validate']> => {
    const registry = new ModelRegistry();
    registry.register(model);
    const rule: Rule = makeRule({ id: 'r', model: model.name, params: { x: SECRET } });
    return new RuleValidator(registry).validate([rule]);
  };

  it('a refusal names the model and the rule, never its errors', () => {
    const result = validate({
      name: 'amount',
      version: '1.0.0',
      validateParams: (): ValidationResult => ({ valid: false, errors: [SECRET] }),
      calculate: () => 0,
    });
    expect(result.paramsFaults.get('r@1')?.cause).toBe('INVALID_PARAMS');
    expect(result.paramsFaults.get('r@1')?.proofDetail).toBe(
      'INVALID_PARAMS: model amount refused the params of r@1',
    );
  });

  it('a malformed result names the model and the rule, never the text', () => {
    const result = validate({
      name: 'amount',
      version: '1.0.0',
      validateParams: () => ({ valid: 'yes', errors: [SECRET] }) as never,
      calculate: () => 0,
    });
    expect(result.paramsFaults.get('r@1')?.cause).toBe('MODEL_ERROR');
    expect(result.paramsFaults.get('r@1')?.proofDetail).toBe(
      'MODEL_ERROR: model amount of r@1 broke its contract in validateParams',
    );
  });
});
