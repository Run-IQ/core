import { describe, it, expect } from 'vitest';
import { sumNumbers } from '@run-iq/spec';
import type { OutputRounding } from '@run-iq/spec';
import { OutputCombiner } from '../../src/engine/OutputCombiner.js';
import { OutputNotFiniteError } from '../../src/errors/OutputNotFiniteError.js';
import { makeRule } from '../helpers.js';

// 9M1 R42: a `number` `sum` is exactly what spec's `sumNumbers` gives, the one implementation its
// verifier recomputes with, so a proof never reads `invalid` from a rounding difference between
// core and spec. The table below compares core's `value` with `sumNumbers` on the same
// contributions and rounding.

const reference = (values: readonly number[], rounding?: OutputRounding): number =>
  sumNumbers(values, rounding);

const sumOf = (values: readonly number[], rounding?: OutputRounding): number => {
  const declaration =
    rounding === undefined
      ? ({ type: 'number', combine: 'sum' } as const)
      : ({ type: 'number', combine: 'sum', rounding } as const);
  const contributions = values.map((value, index) => ({
    rule: makeRule({ id: `r${index}`, model: 'm', priority: 5000 - index }),
    value,
  }));
  const combined = OutputCombiner.combine('value', declaration, contributions, 'throw');
  return combined.output?.value as number;
};

const TABLE: Array<[string, number[], OutputRounding | undefined, number]> = [
  ['a big value and its opposite around a small one', [1e20, 0.1, -1e20], undefined, 0.1],
  ['a big value, five, the opposite', [1e20, 5, -1e20], undefined, 5],
  ['the classic binary pair', [0.1, 0.2], undefined, 0.3],
  ['many tenths', Array.from({ length: 10 }, () => 0.1), undefined, 1],
  ['extreme exponents', [1e308, 1e-300, -1e308], undefined, 1e-300],
  ['small against big', [1e-300, 1e300, -1e300], undefined, 1e-300],
  [
    'the largest finite value around the smallest subnormal',
    [1.79e308, 5e-324, -1.79e308],
    undefined,
    5e-324,
  ],
  ['negative zero never', [-0, 0], undefined, 0],
  ['cancelling', [3, -3], undefined, 0],
  ['a tie rounded half up to an integer', [0.25, 0.25], { scale: 0, mode: 'halfUp' }, 1],
  [
    'a tie rounded half even to the even lower value',
    [1, 0.125],
    { scale: 2, mode: 'halfEven' },
    1.12,
  ],
  [
    'a tie rounded half even to the even upper value',
    [1, 0.135],
    { scale: 2, mode: 'halfEven' },
    1.14,
  ],
  ['a tie rounded half even at zero places', [1.25, 1.25], { scale: 0, mode: 'halfEven' }, 2],
  ['a rounding at the second place', [1.005, 0.001], { scale: 2, mode: 'halfUp' }, 1.01],
];

describe('R42: exact number sums', () => {
  it.each(TABLE)(
    '%s equals the exact reference and its expected value',
    (_name, values, rounding, expected) => {
      expect(sumOf(values, rounding)).toBe(expected);
      expect(reference(values, rounding)).toBe(expected);
    },
  );

  it('gives 0.1 for 1e20, 0.1, -1e20 whatever the order of the inputs', () => {
    const orders = [
      [1e20, 0.1, -1e20],
      [-1e20, 1e20, 0.1],
      [0.1, -1e20, 1e20],
    ];
    expect(orders.map((order) => sumOf(order))).toEqual([0.1, 0.1, 0.1]);
  });

  it('is never -0', () => {
    expect(Object.is(sumOf([-0, -0]), 0)).toBe(true);
  });

  it('throws OutputNotFiniteError for a sum that is not finite', () => {
    expect(() => sumOf([1.7e308, 1.7e308])).toThrow(OutputNotFiniteError);
  });

  it('agrees with sumNumbers on 300 seeded lists of mixed magnitudes, with and without rounding', () => {
    // mulberry32: the same seed gives the same lists
    let a = 20261202;
    const random = (): number => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const magnitudes = [1e-300, 1e-10, 1e-3, 0.1, 1, 7, 1e3, 1e9, 1e15, 1e20, 1e100, 1e300];
    for (let round = 0; round < 300; round += 1) {
      const count = 1 + Math.floor(random() * 8);
      const values = Array.from({ length: count }, () => {
        const magnitude = magnitudes[Math.floor(random() * magnitudes.length)] as number;
        const value = magnitude * (random() * 2 - 1) * (random() < 0.3 ? 1 : 0.5);
        return Number.isFinite(value) ? value : 0;
      });
      // an opposite of the biggest, so cancellation is exercised
      if (random() < 0.4) values.push(-(values[0] as number));
      const rounding: OutputRounding | undefined =
        random() < 0.3 ? { scale: Math.floor(random() * 5), mode: 'halfUp' } : undefined;
      expect(sumOf(values, rounding), `round ${round}`).toBe(reference(values, rounding));
    }
  });
});
