import { describe, expect, it } from 'vitest';
import { runEngineOracle } from './realEngineOracle.js';

describe('9M2 real-engine oracle fast suite', () => {
  it('checks 4,000 seeded sets through PPEEngine', async () => {
    const report = await runEngineOracle(7, 4_000);
    process.stdout.write(
      `oracle fast: compared=${report.compared} loops=${report.loops} distinct=${report.distinct}`,
    );
    expect(report.differences).toEqual([]);
    expect(report.compared).toBeGreaterThan(3_500);
    expect(report.distinct).toBeGreaterThan(3_500);
    expect(Object.values(report.kinds).every((count) => count > 0)).toBe(true);
  }, 120_000);
});
