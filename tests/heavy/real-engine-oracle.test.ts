import { describe, expect, it } from 'vitest';
import { runEngineOracle } from '../engine/realEngineOracle.js';

describe('9M2 real-engine oracle heavy suite', () => {
  it('checks 20,000 seeded sets through PPEEngine', async () => {
    const report = await runEngineOracle(7, 20_000);
    process.stdout.write(
      `oracle heavy: compared=${report.compared} loops=${report.loops} distinct=${report.distinct}`,
    );
    expect(report.differences).toEqual([]);
    expect(report.compared).toBeGreaterThan(18_000);
    expect(report.distinct).toBeGreaterThan(18_000);
    expect(Object.values(report.kinds).every((count) => count > 0)).toBe(true);
  }, 180_000);
});
