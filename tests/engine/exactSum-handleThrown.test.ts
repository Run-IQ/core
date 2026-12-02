import { describe, expect, it, vi } from 'vitest';
import { SpecError, sumNumbers } from '@run-iq/spec';
import type { OutputDeclaration } from '@run-iq/spec';
import { OutputCombiner } from '../../src/engine/OutputCombiner.js';
import { makeRule } from '../helpers.js';

vi.mock('../../src/utils/reflect.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/utils/reflect.js')>(
    '../../src/utils/reflect.js',
  );
  return {
    ...actual,
    handleThrown: vi.fn(() => {
      throw new Error('handleThrown must not run for spec arithmetic');
    }),
  };
});

vi.mock('@run-iq/spec', async () => {
  const actual = await vi.importActual<typeof import('@run-iq/spec')>('@run-iq/spec');
  return { ...actual, sumNumbers: vi.fn(actual.sumNumbers) };
});

const mockedSumNumbers = vi.mocked(sumNumbers);

const declaration: OutputDeclaration = {
  type: 'number',
  combine: 'sum',
  rounding: { scale: 2, mode: 'halfUp' },
};

describe('R42: spec arithmetic errors', () => {
  it('does not handle a synchronous spec error as foreign thrown code', () => {
    mockedSumNumbers.mockImplementationOnce(() => {
      throw new SpecError('INVALID_ROUNDING', 'rounding refused');
    });

    let caught: unknown;
    try {
      OutputCombiner.combine(
        'value',
        declaration,
        [{ rule: makeRule({ id: 'r', model: 'm' }), value: 1 }],
        'throw',
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toMatchObject({ name: 'SpecError', code: 'INVALID_ROUNDING' });
  });
});
