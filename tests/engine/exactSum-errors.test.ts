import { describe, expect, it, vi } from 'vitest';
import { SpecError, sumNumbers } from '@run-iq/spec';
import type { OutputDeclaration } from '@run-iq/spec';
import { OutputCombiner } from '../../src/engine/OutputCombiner.js';
import { makeRule } from '../helpers.js';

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

const combine = (): never => {
  OutputCombiner.combine(
    'value',
    declaration,
    [{ rule: makeRule({ id: 'r', model: 'm' }), value: 1 }],
    'throw',
  );
  throw new Error('sumNumbers did not throw');
};

describe('R42: number-sum error mapping', () => {
  it('passes through a spec error with another code unchanged', () => {
    const error = new SpecError('INVALID_ROUNDING', 'rounding refused');
    mockedSumNumbers.mockImplementationOnce(() => {
      throw error;
    });

    let caught: unknown;
    try {
      combine();
    } catch (thrown) {
      caught = thrown;
    }

    expect(caught).toBe(error);
  });

  it('passes through a non-spec error with INVALID_NUMBER unchanged', () => {
    const error = Object.assign(new Error('foreign failure'), { code: 'INVALID_NUMBER' });
    mockedSumNumbers.mockImplementationOnce(() => {
      throw error;
    });

    let caught: unknown;
    try {
      combine();
    } catch (thrown) {
      caught = thrown;
    }

    expect(caught).toBe(error);
  });
});
