import { describe, it, expect } from 'vitest';
import { addDecimals, numberToDecimal, roundDecimal } from '@run-iq/spec';
import type { OutputRounding } from '@run-iq/spec';
import { OutputCombiner } from '../../src/engine/OutputCombiner.js';
import { OutputNotFiniteError } from '../../src/errors/OutputNotFiniteError.js';
import { makeRule } from '../helpers.js';

// 9M1 R42: a `number` `sum` is the exact sum of its contributions (every partial sum exact), then
// rounded by the output's rounding, then the nearest number, never -0. The reference below is
// built from spec's exported exact decimal functions, so a proof never reads `invalid` from a
// rounding difference between core and spec's verifier.

const reference = (values: readonly number[], rounding?: OutputRounding): number => {
  let total = '0';
  for (const value of values) total = addDecimals(total, numberToDecimal(value));
  const text = rounding === undefined ? total : roundDecimal(total, rounding);
  const result = Number(text);
  return result === 0 ? 0 : result;
};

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

const TABLE: Array<[string, number[], OutputRounding | undefined]> = [
  ['a big value and its opposite around a small one', [1e20, 0.1, -1e20], undefined],
  ['a big value, five, the opposite', [1e20, 5, -1e20], undefined],
  ['the classic binary pair', [0.1, 0.2], undefined],
  ['many tenths', Array.from({ length: 10 }, () => 0.1), undefined],
  ['extreme exponents', [1e308, 1e-300, -1e308], undefined],
  ['small against big', [1e-300, 1e300, -1e300], undefined],
  ['negative zero never', [-0, 0], undefined],
  ['cancelling', [3, -3], undefined],
  ['a tie rounded half up to an integer', [0.25, 0.25], { scale: 0, mode: 'halfUp' }],
  ['a tie rounded half even', [1.25, 1.25], { scale: 0, mode: 'halfEven' }],
  ['a rounding at the second place', [1.005, 0.001], { scale: 2, mode: 'halfUp' }],
];

describe('R42: exact number sums', () => {
  it.each(TABLE)('%s equals the exact reference', (_name, values, rounding) => {
    expect(sumOf(values, rounding)).toBe(reference(values, rounding));
  });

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
});
