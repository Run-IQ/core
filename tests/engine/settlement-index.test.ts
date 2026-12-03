import { describe, expect, it } from 'vitest';
import { EXCEPTION_MODEL } from '@run-iq/spec';
import type { DimensionSpec } from '@run-iq/spec';
import { findStratificationCycle } from '../../src/engine/settlement.js';
import { makeRule } from '../helpers.js';

describe('the dimension index tells apart the specs that differ', () => {
  const cases: ReadonlyArray<[string, DimensionSpec, DimensionSpec]> = [
    ['match', { anyOf: ['eu'], match: 'any' }, { anyOf: ['eu'], match: 'all' }],
    ['ref', { anyOf: ['eu'] }, { ref: 'geo', anyOf: ['eu'] }],
    ['except', { ref: 'geo', anyOf: ['eu'] }, { ref: 'geo', anyOf: ['eu'], except: ['other'] }],
  ];
  it.each(cases)('%s: 1,000 rules of the other spec are not read', (_name, wanted, other) => {
    const rules = [
      makeRule({ id: 'wanted', model: 'm', priority: 1, dimensions: { region: wanted } } as never),
      ...Array.from({ length: 1_000 }, (_, index) =>
        makeRule({
          id: `o${index}`,
          model: 'm',
          priority: 1,
          dimensions: { region: other },
        } as never),
      ),
      makeRule({
        id: 'carrier',
        model: EXCEPTION_MODEL,
        priority: 10,
        exceptions: [{ kind: 'inhibit', targets: { dimensions: { region: wanted } } }],
      } as never),
    ];
    const metrics = { steps: 0 };
    expect(findStratificationCycle(rules, metrics)).toBeUndefined();
    expect(metrics.steps).toBeLessThan(1_500);
  });
});
