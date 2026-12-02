import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ERROR_CAUSES as specCauses } from '@run-iq/spec';
import * as core from '../../src/index.js';
import { charsOfOutcomes, charsOfResultOutcomes } from '../../src/engine/ruleOutcome.js';
import { PPEEngine } from '../../src/engine/PPEEngine.js';
import { SnapshotSerializer } from '../../src/snapshot/SnapshotSerializer.js';
import { makeRule, makeInput, StubModel, InMemorySnapshotAdapter } from '../helpers.js';

describe('R2: one list of causes', () => {
  it("core re-exports spec's ERROR_CAUSES, the same frozen object", () => {
    expect(core.ERROR_CAUSES).toBe(specCauses);
    expect(Object.isFrozen(core.ERROR_CAUSES)).toBe(true);
    expect(core.ERROR_CAUSES.length).toBeGreaterThan(0);
  });
});

describe('R9 and ruling 22: the deprecated reasons and the removed one', () => {
  const source = readFileSync(join(process.cwd(), 'src/types/result.ts'), 'utf8');
  const block = (reason: string): string => {
    const at = source.indexOf(`| '${reason}'`);
    expect(at, `${reason} is in SkipReason`).toBeGreaterThan(-1);
    return source.slice(source.lastIndexOf('/**', at), at);
  };

  for (const reason of [
    'DSL_ERROR',
    'DSL_NOT_FOUND',
    'INVALID_PARAMS',
    'CHECKSUM_MISMATCH',
    'INVALID_RULE',
    'OUTPUT_MISMATCH',
    'MODEL_ERROR',
  ]) {
    it(`${reason} stays for plugins, marked deprecated: core reports a pending ERROR`, () => {
      expect(block(reason)).toContain('@deprecated core reports it as a pending ERROR');
    });
  }

  it('CONDITION_TIMEOUT is removed (ruling 22): no backward compatibility', () => {
    expect(source).not.toContain('CONDITION_TIMEOUT');
  });

  it('the reasons that stay are not deprecated', () => {
    for (const reason of [
      'INACTIVE_DATE',
      'CONDITION_FALSE',
      'TAG_MISMATCH',
      'PLUGIN',
      'INHIBITED',
    ]) {
      expect(block(reason)).not.toContain('@deprecated');
    }
  });
});

describe('R4: the two lists of every result', () => {
  const engine = (): PPEEngine =>
    new PPEEngine({
      plugins: [
        {
          name: 'h',
          version: '1.0.0',
          onInit: (c) => c.modelRegistry.register(new StubModel('m', 5)),
        },
      ],
      dsls: [],
      strict: false,
      snapshot: new InMemorySnapshotAdapter(),
    });

  it('R4: the result has pendingRules and readsUndeclared, both frozen; a clean run has no pending rule', async () => {
    const result = await engine().evaluate([makeRule({ id: 'a', model: 'm' })], makeInput());
    expect(result.pendingRules).toEqual([]);
    // StubModel declares no `listVariables`: its reads are unknown (R25)
    expect(result.readsUndeclared).toEqual(['a@1']);
    expect(Object.isFrozen(result.pendingRules)).toBe(true);
    expect(Object.isFrozen(result.readsUndeclared)).toBe(true);
  });

  it('afterEvaluate cannot push into them: the view is frozen', async () => {
    const pushing = new PPEEngine({
      plugins: [
        {
          name: 'h',
          version: '1.0.0',
          onInit: (c) => c.modelRegistry.register(new StubModel('m', 5)),
          afterEvaluate: (_input, view) => {
            (view.pendingRules as unknown as unknown[]).push({});
          },
        },
      ],
      dsls: [],
      strict: false,
    });
    const error = await pushing
      .evaluate([makeRule({ id: 'a', model: 'm' })], makeInput())
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'PLUGIN_HOOK', hook: 'afterEvaluate' });
  });
});

describe('R47: the proofDetail of every skip counts toward the record precheck', () => {
  const tagged = Array.from({ length: 30 }, (_, index) =>
    makeRule({ id: `r${index}`, model: 'm', tags: ['x'.repeat(200)] }),
  );
  const run = async (maxRecordLength: number): Promise<unknown> =>
    new PPEEngine({
      plugins: [
        {
          name: 'h',
          version: '1.0.0',
          onInit: (c) => c.modelRegistry.register(new StubModel('m', 5)),
        },
      ],
      dsls: [],
      strict: false,
      limits: { maxRecordLength },
    })
      .evaluate(
        tagged,
        makeInput({ meta: { tenantId: 't', effectiveDate: '2025-01-01', tags: ['y'] } }),
      )
      .then(
        () => undefined,
        (error: unknown) => error,
      );

  const UNWEIGHTED_GAP = 30_850;
  const successful = (): Promise<unknown> =>
    new PPEEngine({
      plugins: [
        {
          name: 'h',
          version: '1.0.0',
          onInit: (c) => c.modelRegistry.register(new StubModel('m', 5)),
        },
      ],
      dsls: [],
      strict: false,
    }).evaluate(
      tagged,
      makeInput({ meta: { tenantId: 't', effectiveDate: '2025-01-01', tags: ['y'] } }),
    );

  it('is refused by the precheck, before the record is serialized', async () => {
    const spy = vi.spyOn(SnapshotSerializer, 'serialize');
    try {
      // The smallest limit at which the evaluation passes: the size of the whole record.
      let passing = 4_000;
      while ((await run(passing)) !== undefined) passing += 500;
      while ((await run(passing - 100)) === undefined) passing -= 100;
      // The smallest limit at which the precheck lets the evaluation reach the serializer.
      let reached = passing;
      for (;;) {
        spy.mockClear();
        const error = await run(reached - 50);
        if (spy.mock.calls.length > 0 || error === undefined) reached -= 50;
        else break;
      }
      // The precheck is a lower bound of the record. Without the outcomes the gap between it and
      // the record is UNWEIGHTED_GAP (measured on the engine without R47); weighing them closes
      // exactly their length, to the step of the search.
      const outcomes = charsOfOutcomes(
        ((await successful()) as { skippedRules: Array<{ proofDetail: string }> }).skippedRules,
        [],
      );
      expect(outcomes).toBeGreaterThan(6_000);
      expect(passing - reached).toBeLessThanOrEqual(UNWEIGHTED_GAP - outcomes + 100);
      spy.mockClear();
      expect(await run(reached - 50)).toMatchObject({ limit: 'maxRecordLength' });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('R47: charsOfOutcomes weighs skips, pending proofDetail and missing pointers', () => {
  it('counts the exact serialized length of each text', () => {
    const rule = makeRule({ id: 'r', model: 'm' });
    const pending = {
      rule,
      reason: 'CONDITION_FAULT',
      detail: 'ignored',
      proofDetail: 'abc',
      missing: ['/a', '/bc'],
    } as unknown as Parameters<typeof charsOfOutcomes>[1][number];
    // '"x"' is 3 characters, '"abc"' 5, '"/a"' 4, '"/bc"' 5.
    expect(charsOfOutcomes([{ proofDetail: 'x' }], [])).toBe(3);
    expect(charsOfOutcomes([], [pending])).toBe(5 + 4 + 5);
    expect(charsOfOutcomes([{ proofDetail: 'x' }], [pending])).toBe(3 + 14);
    // the engine weighs a result through this function: both lists count
    expect(
      charsOfResultOutcomes({
        skippedRules: [{ proofDetail: 'x' }],
        pendingRules: [pending],
      }),
    ).toBe(3 + 14);
    expect(charsOfResultOutcomes({ skippedRules: [], pendingRules: [] })).toBe(0);
  });
});
