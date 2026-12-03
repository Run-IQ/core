import { describe, it } from 'vitest';
import { runRealEngineOracle } from '../engine/realEngineOracle.js';

describe('9M2 real-engine oracle heavy suite', () => {
  it('checks 20,000 seeded sets through PPEEngine', async () => {
    await runRealEngineOracle(20_000);
  }, 180_000);
});
