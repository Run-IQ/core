import { describe, it, expect } from 'vitest';
import { EXCEPTION_MODEL } from '@run-iq/spec';
import { RuleValidator } from '../../src/security/RuleValidator.js';
import { ModelRegistry } from '../../src/registry/ModelRegistry.js';
import { makeRule, StubModel } from '../helpers.js';
import type { CalculationModel, ValidationResult } from '../../src/types/model.js';
import type { Rule } from '../../src/types/rule.js';
import { ValidationError } from '../../src/errors/ValidationError.js';

describe('RuleValidator', () => {
  it('passes rules with valid checksum', () => {
    const registry = new ModelRegistry();
    registry.register(new StubModel('m'));
    const validator = new RuleValidator(registry);

    const rule = makeRule({ id: 'r1', model: 'm', params: { rate: 0.18 } });
    const result = validator.validate([rule]);
    expect(result.valid).toHaveLength(1);
    expect(result.paramsFaults.size).toBe(0);
  });

  it('rejects rules with tampered checksum: a ValidationError by default, pending in skip mode', () => {
    const registry = new ModelRegistry();
    registry.register(new StubModel('m'));
    const rule = makeRule({ id: 'r1', model: 'm', params: { rate: 0.18 } });
    // Tamper the checksum
    const tampered = { ...rule, checksum: 'bad_checksum' };
    expect(() => new RuleValidator(registry).validate([tampered])).toThrow(ValidationError);
    const result = new RuleValidator(registry, 'skip').validate([tampered]);
    expect(result.paramsFaults.size).toBe(0);
    expect(result.pending).toHaveLength(1);
    expect(result.pending[0]!.detail).toBe(
      'CHECKSUM_MISMATCH: checksum of r1@1 does not match its content',
    );
  });

  it('rejects rules with invalid params', () => {
    const badModel: CalculationModel = {
      name: 'bad',
      version: '1.0.0',
      validateParams: (): ValidationResult => ({ valid: false, errors: ['bad param'] }),
      calculate: (_i: Record<string, unknown>, _r: Readonly<Rule>, _p: unknown) => 0,
    };
    const registry = new ModelRegistry();
    registry.register(badModel);
    const validator = new RuleValidator(registry);

    const rule = makeRule({ id: 'r1', model: 'bad', params: { x: 1 } });
    const result = validator.validate([rule]);
    expect(result.valid).toEqual([rule]);
    expect(result.paramsFaults.size).toBe(1);
    expect(result.paramsFaults.get('r1@1')).toEqual({
      cause: 'INVALID_PARAMS',
      detail: 'INVALID_PARAMS: Invalid params for rule r1@1 (model bad): bad param',
      proofDetail: 'INVALID_PARAMS: model bad refused the params of r1@1',
    });
  });

  it('says so when a model refuses params without giving errors', () => {
    const registry = new ModelRegistry();
    registry.register({
      name: 'mute',
      version: '1.0.0',
      validateParams: (): ValidationResult => ({ valid: false }),
      calculate: () => 0,
    });
    const result = new RuleValidator(registry).validate([makeRule({ id: 'r1', model: 'mute' })]);
    expect(result.valid).toHaveLength(1);
    expect([...result.paramsFaults].map(([key, f]) => [key, f.cause, f.detail])).toEqual([
      [
        'r1@1',
        'INVALID_PARAMS',
        'INVALID_PARAMS: Invalid params for rule r1@1 (model mute): the model gave no error',
      ],
    ]);
  });

  it('names the slot and the rule in the refusal of a checksum mismatch', () => {
    const rule = { ...makeRule({ id: 'r1', model: 'm' }), checksum: 'f'.repeat(64) };
    const error = (() => {
      try {
        new RuleValidator(new ModelRegistry()).validate([rule]);
      } catch (thrown) {
        return thrown as ValidationError;
      }
      return undefined;
    })();
    expect(error?.message).toBe('Checksum mismatch for rule r1@1');
    expect(error?.reasons).toEqual(['rules/0 r1@1: checksum does not match its content']);
  });

  it('makes an exception carrier without exceptions pending INVALID_RULE with the spec message', () => {
    const carrier = { ...makeRule({ id: 'X', model: 'm' }), model: EXCEPTION_MODEL };
    const result = new RuleValidator(new ModelRegistry(), 'skip').validate([carrier]);
    expect(result.valid).toEqual([]);
    expect(result.pending.map((p) => [p.reason, p.detail])).toEqual([
      [
        'ERROR',
        'INVALID_RULE: Invalid rule X@1: exceptions must list at least one exception: ' +
          'a rule of model "@run-iq/exception" only carries exceptions',
      ],
    ]);
  });

  it('never validates the params of an exception carrier', () => {
    const registry = new ModelRegistry();
    // A plugin registering the reserved name does not make core validate carrier params.
    registry.register({
      name: EXCEPTION_MODEL,
      version: '1.0.0',
      validateParams: (): ValidationResult => ({ valid: false, errors: ['refused'] }),
      calculate: () => 0,
    });
    const carrier = makeRule({
      id: 'X',
      model: EXCEPTION_MODEL,
      exceptions: [{ kind: 'inhibit', targets: { ids: ['a'] } }],
    });
    const result = new RuleValidator(registry).validate([carrier]);
    expect(result.valid).toEqual([carrier]);
    expect(result.paramsFaults.size).toBe(0);
  });

  it('makes a malformed rule pending INVALID_RULE with the spec error as detail (skip mode)', () => {
    const validator = new RuleValidator(new ModelRegistry(), 'skip');
    const rule = makeRule({ id: 'r1', model: 'm' });
    const malformed = { ...rule, effectiveFrom: new Date('not a date') };
    const result = validator.validate([malformed]);
    expect(result.valid).toHaveLength(0);
    expect(result.paramsFaults.size).toBe(0);
    expect(result.pending).toHaveLength(1);
    expect(result.pending[0]!.reason).toBe('ERROR');
    expect(result.pending[0]!.detail).toMatch(/^INVALID_RULE: Invalid rule r1@1: .*effectiveFrom/);
  });

  it('throws a ValidationError for a malformed rule when onChecksumMismatch is throw', () => {
    const validator = new RuleValidator(new ModelRegistry(), 'throw');
    const rule = makeRule({ id: 'r1', model: 'm' });
    expect(() => validator.validate([{ ...rule, version: 1.5 }])).toThrow(ValidationError);
    expect(() => validator.validate([{ ...rule, version: 1.5 }])).toThrow(/Invalid rule r1@1\.5/);
  });
});
