import { describe, expect, it } from 'vitest';
import { ALWAYS_OPEN, RuleFilter } from '../../src/engine/RuleFilter.js';
import type { EvaluationInput } from '../../src/types/input.js';
import type { Rule } from '../../src/types/rule.js';
import { DSLRegistry } from '../../src/registry/DSLRegistry.js';
import { PluginSandbox } from '../../src/security/PluginSandbox.js';

describe('RuleFilter Date construction', () => {
  it('uses the canonical open bound and does not need to construct one', async () => {
    expect(ALWAYS_OPEN.effectiveFrom).toBe('0000-01-01');

    const rule = {
      id: 'r1',
      version: 1,
      model: 'm',
      params: {},
      priority: 1,
      effectiveFrom: '0001-01-01',
      effectiveUntil: null,
      dimensions: {},
      tags: [],
      checksum: 'a'.repeat(64),
    } as unknown as Rule;
    const input = {
      requestId: 'r1',
      data: {},
      meta: { tenantId: 't' },
    } as EvaluationInput;

    const filter = new RuleFilter(new DSLRegistry(), new PluginSandbox());
    const result = await filter.filter([rule], input, new Date('0001-01-01T00:00:00.000Z'));
    expect(result.passed).toEqual([rule]);
  });
});
