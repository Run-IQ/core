import { describe, it } from 'vitest';
import { runSelectorOracle } from '../engine/selectorOracle.js';
import { runSettlementOracle } from '../engine/settlementOracle.js';

describe('9M2 settlement oracle', () => {
  it('matches the independent reference and oracle on 20,000 seeded sets', () => {
    runSettlementOracle(20_000);
  }, 120_000);

  it('matches a reference with its own selectors on 20,000 random sets', () => {
    runSelectorOracle(20_000, 13);
  }, 120_000);
});
