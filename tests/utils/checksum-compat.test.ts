import { describe, it, expect } from 'vitest';
import { computeRuleChecksum as specChecksum } from '@run-iq/spec';
import { PPEEngine, ValidationError, computeRuleChecksum, hydrateRule } from '../../src/index.js';
import type { Rule } from '../../src/index.js';
import { makeInput, StubModel, StubPlugin } from '../helpers.js';

function sealedRule(): Rule {
  const definition = {
    id: 'vat',
    version: 1,
    model: 'm',
    params: { rate: 0.18 },
    priority: 100,
    effectiveFrom: new Date('2025-01-01'),
    effectiveUntil: null,
    dimensions: {},
    tags: [],
  };
  return { ...definition, checksum: computeRuleChecksum(definition) };
}

function engine(onChecksumMismatch?: 'throw' | 'skip'): PPEEngine {
  return new PPEEngine({
    plugins: [new StubPlugin('test', [new StubModel('m', 42)])],
    dsls: [],
    strict: false,
    ...(onChecksumMismatch === undefined ? {} : { onChecksumMismatch }),
  });
}

const input = makeInput({ meta: { tenantId: 't', effectiveDate: new Date('2025-06-01') } });

describe('checksum compatibility with @run-iq/spec', () => {
  it('seals with the spec checksum, dates normalized', () => {
    const rule = sealedRule();
    expect(rule.checksum).toBe(specChecksum(rule));
    // A Date is an instant, written in its ISO form; a civil date is another bound, so another
    // checksum (spec, tasks 9C and 9D).
    expect(computeRuleChecksum({ ...rule, effectiveFrom: '2025-01-01T00:00:00.000Z' })).toBe(
      rule.checksum,
    );
    expect(computeRuleChecksum({ ...rule, effectiveFrom: '2025-01-01' })).not.toBe(rule.checksum);
  });

  it('a rule sealed by core passes engine.evaluate', async () => {
    const result = await engine().evaluate([sealedRule()], input);
    expect(result.skippedRules).toEqual([]);
    expect(result.appliedRules.map((r) => r.id)).toEqual(['vat']);
  });

  it('the same rule rebuilt by hydrateRule from JSON passes too', async () => {
    const raw = JSON.parse(JSON.stringify(sealedRule())) as Record<string, unknown>;
    const rule = hydrateRule(raw);
    expect(rule.effectiveFrom).toBeInstanceOf(Date);
    expect(rule.checksum).toBe(sealedRule().checksum);
    const result = await engine().evaluate([rule], input);
    expect(result.appliedRules.map((r) => r.id)).toEqual(['vat']);
  });

  it('a rule whose params.rate changed after sealing is refused (throw is the default), or pending CHECKSUM_MISMATCH in skip mode', async () => {
    const tampered: Rule = { ...sealedRule(), params: { rate: 0.2 } };
    await expect(engine().evaluate([tampered], input)).rejects.toMatchObject({
      name: 'ValidationError',
      message: 'Checksum mismatch for rule vat@1',
    });
    const result = await engine('skip').evaluate([tampered], input);
    expect(result.appliedRules).toEqual([]);
    expect(result.skippedRules).toEqual([]);
    expect(result.pendingRules.map((p) => [p.reason, p.detail])).toEqual([
      ['ERROR', 'CHECKSUM_MISMATCH: checksum of vat@1 does not match its content'],
    ]);
  });

  it('hydrateRule keeps the stored checksum, so a tampered row is still detected', async () => {
    const raw = JSON.parse(JSON.stringify(sealedRule())) as Record<string, unknown>;
    raw.params = { rate: 0.2 };
    await expect(engine().evaluate([hydrateRule(raw)], input)).rejects.toMatchObject({
      name: 'ValidationError',
      message: 'Checksum mismatch for rule vat@1',
    });
    const result = await engine('skip').evaluate([hydrateRule(raw)], input);
    expect(result.pendingRules.map((p) => p.proofDetail)).toEqual([
      'CHECKSUM_MISMATCH: checksum of vat@1 does not match its content',
    ]);
  });

  it('a malformed rule does not crash the evaluation in skip mode: it is pending INVALID_RULE', async () => {
    const malformed: Rule = {
      ...sealedRule(),
      id: 'vat-bad',
      effectiveUntil: new Date('2024-01-01'),
    };
    await expect(engine().evaluate([malformed, sealedRule()], input)).rejects.toMatchObject({
      name: 'ValidationError',
    });
    const result = await engine('skip').evaluate([malformed, sealedRule()], input);
    expect(result.appliedRules.map((r) => r.id)).toEqual(['vat']);
    expect(result.skippedRules).toEqual([]);
    expect(result.pendingRules).toHaveLength(1);
    expect(result.pendingRules[0]!.reason).toBe('ERROR');
    expect(result.pendingRules[0]!.detail).toMatch(/^INVALID_RULE: .*window/);
    expect(result.pendingRules[0]!.proofDetail).toBe(
      'INVALID_RULE: rule vat-bad@1 is malformed (INVALID_RULE)',
    );
  });

  it('hydrateRule reports an invalid definition as a ValidationError', () => {
    const raw = JSON.parse(JSON.stringify(sealedRule())) as Record<string, unknown>;
    raw.effectiveFrom = '2025-01-01T00:00:00';
    expect(() => hydrateRule(raw)).toThrow(ValidationError);
    expect(() => hydrateRule(raw)).toThrow(/vat@1/);
  });

  it('hydrateRule lists every problem of an invalid definition', () => {
    const raw = JSON.parse(JSON.stringify(sealedRule())) as Record<string, unknown>;
    raw.effectiveFrom = 'invalid-date';
    raw.tags = 'not-an-array';
    try {
      hydrateRule(raw);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationError);
      const reasons = (error as ValidationError).reasons;
      expect(reasons).toHaveLength(2);
      expect(reasons[0]).toMatch(/^effectiveFrom/);
      expect(reasons[1]).toMatch(/^tags must be an array/);
    }
  });

  it.each([
    ['a date-time without a zone', { effectiveFrom: '2025-01-01T00:00:00' }],
    ['an empty window', { effectiveUntil: '2025-01-01' }],
    ['missing params', { params: undefined }],
    ['a non-integer version', { version: 1.5 }],
  ])('hydrateRule throws a ValidationError on %s', (_case, change) => {
    const raw = {
      ...(JSON.parse(JSON.stringify(sealedRule())) as Record<string, unknown>),
      ...change,
    };
    expect(() => hydrateRule(raw)).toThrow(ValidationError);
  });
});
