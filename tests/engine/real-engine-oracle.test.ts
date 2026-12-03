import { describe, it } from 'vitest';
import { runRealEngineOracle } from './realEngineOracle.js';

describe('9M2 real-engine oracle fast suite', () => {
  it('checks 4,000 seeded sets through PPEEngine', async () => {
    await runRealEngineOracle(4_000);
  }, 120_000);
});
