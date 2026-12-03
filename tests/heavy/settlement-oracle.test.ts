import { describe, it } from 'vitest';
import { runSettlementOracle } from '../engine/settlementOracle.js';

describe('9M2 settlement oracle', () => {
  it('matches the independent reference and oracle on 20,000 seeded sets', () => {
    runSettlementOracle(20_000);
  }, 120_000);
});
