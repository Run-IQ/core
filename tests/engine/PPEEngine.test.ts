import { describe, it, expect, vi } from 'vitest';
import { EXCEPTION_MODEL } from '@run-iq/spec';
import type { OutputDeclaration } from '@run-iq/spec';
import { PPEEngine } from '../../src/engine/PPEEngine.js';
import { ValidationError } from '../../src/errors/ValidationError.js';
// Imported from the package entry: both errors are public.
import { DecimalPrecisionError, OutputNotFiniteError, PluginHookError } from '../../src/index.js';
import { VERSION } from '../../src/utils/version.js';
import {
  makeRule,
  makeInput,
  StubModel,
  StubPlugin,
  StubDSL,
  InMemorySnapshotAdapter,
  ValueModel,
  permutations,
  expectSameFailure,
} from '../helpers.js';
import type { CalculationModel } from '../../src/types/model.js';
import type { DSLEvaluator } from '../../src/types/dsl.js';
import type { UnsealedResult } from '../../src/types/result.js';
import type { OutputValue } from '../../src/types/output.js';
import type { EvaluationInput } from '../../src/types/input.js';
import type { PPEPlugin } from '../../src/types/plugin.js';

describe('PPEEngine', () => {
  it('evaluates rules end-to-end', async () => {
    const model = new StubModel('m', 250);
    const plugin = new StubPlugin('test', [model]);
    const adapter = new InMemorySnapshotAdapter();

    const engine = new PPEEngine({
      plugins: [plugin],
      dsls: [],
      snapshot: adapter,
      strict: false,
    });

    const rules = [makeRule({ id: 'r1', model: 'm', params: {} })];
    const result = await engine.evaluate(rules, makeInput());

    expect(result.value).toBe(250);
    expect(result.appliedRules).toHaveLength(1);
    expect(result.engineVersion).toBe(VERSION);
    expect(result).not.toHaveProperty('snapshotId');
    // The snapshot is still saved: the adapter answers `exists` for the requestId.
    expect(await adapter.exists(result.requestId)).toBe(true);
    expect(result.trace.steps).toHaveLength(1);
  });

  it('rejects invalid input', async () => {
    const engine = new PPEEngine({
      plugins: [],
      dsls: [],
      strict: false,
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expect(engine.evaluate([], {} as any)).rejects.toThrow(ValidationError);
  });

  it('refuses a rule with a checksum mismatch by default, and makes it pending in skip mode', async () => {
    const model = new StubModel('m', 100);
    const plugin = new StubPlugin('test', [model]);
    const rule = { ...makeRule({ id: 'r1', model: 'm', params: { x: 1 } }), checksum: 'bad' };

    const refusing = new PPEEngine({ plugins: [plugin], dsls: [], strict: false });
    await expect(refusing.evaluate([rule], makeInput())).rejects.toThrow(ValidationError);

    const engine = new PPEEngine({
      plugins: [new StubPlugin('test2', [new StubModel('m', 100)])],
      dsls: [],
      strict: false,
      onChecksumMismatch: 'skip',
    });
    const result = await engine.evaluate([rule], makeInput());

    // a pending rule feeds `value`: it is undetermined, never 0
    expect(result.value).toBeUndefined();
    expect(result.outputs['value']).toMatchObject({ status: 'undetermined', pending: ['r1'] });
    expect(result.skippedRules).toEqual([]);
    expect(result.pendingRules).toHaveLength(1);
    expect(result.pendingRules[0]!.reason).toBe('ERROR');
    expect(result.pendingRules[0]!.detail).toBe(
      'CHECKSUM_MISMATCH: checksum of r1@1 does not match its content',
    );
  });

  it('makes a rule with an unregistered DSL pending', async () => {
    const model = new StubModel('m', 100);
    const plugin = new StubPlugin('test', [model]);

    const engine = new PPEEngine({
      plugins: [plugin],
      dsls: [],
      strict: false,
    });

    const rule = makeRule({
      id: 'r1',
      model: 'm',
      params: {},
      condition: { dsl: 'nonexistent', value: {} },
    });

    const result = await engine.evaluate([rule], makeInput());
    expect(result.skippedRules).toEqual([]);
    expect(result.pendingRules).toHaveLength(1);
    expect(result.pendingRules[0]!.detail).toBe('DSL_NOT_FOUND: DSL not found: nonexistent');
    expect(result.value).toBeUndefined();
  });

  it('records dslVersions in result', async () => {
    const model = new StubModel('m', 100);
    const plugin = new StubPlugin('test', [model]);
    const dsl = new StubDSL('jsonlogic');

    const engine = new PPEEngine({
      plugins: [plugin],
      dsls: [dsl],
      strict: false,
    });

    const rules = [makeRule({ id: 'r1', model: 'm', params: {} })];
    const result = await engine.evaluate(rules, makeInput());
    expect(result.dslVersions['jsonlogic']).toBe('1.0.0');
  });

  it('fails the evaluation when a plugin hook throws, and tells the plugin', async () => {
    const model = new StubModel('m', 100);

    const errorPlugin = new StubPlugin('erroring', [model]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (errorPlugin as any).beforeEvaluate = () => {
      throw new Error('hook crash');
    };

    const engine = new PPEEngine({
      plugins: [errorPlugin],
      dsls: [],
      strict: false,
    });

    const rules = [makeRule({ id: 'r1', model: 'm', params: {} })];
    // Fail closed: no decision is returned without what the plugin was to prepare.
    const error = await engine.evaluate(rules, makeInput()).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(PluginHookError);
    expect(error).toMatchObject({
      plugin: 'erroring',
      hook: 'beforeEvaluate',
      message: 'plugin erroring beforeEvaluate failed: hook crash',
    });
    expect(errorPlugin.errors).toHaveLength(1);
    expectSameFailure(errorPlugin.errors[0], error);
  });

  it('applies native exceptions before evaluation and never evaluates an exception-only rule', async () => {
    const engine = new PPEEngine({
      plugins: [new StubPlugin('test', [new StubModel('m', 100)])],
      dsls: [],
      strict: false,
    });
    const exception = makeRule({
      id: 'X',
      model: EXCEPTION_MODEL,
      priority: 9000,
      exceptions: [{ kind: 'inhibit', targets: { ids: ['B'] } }],
    });
    const rules = [exception, makeRule({ id: 'A', model: 'm' }), makeRule({ id: 'B', model: 'm' })];
    const result = await engine.evaluate(rules, makeInput());
    expect(result.value).toBe(100);
    // the fired carrier is applied, with no breakdown item and no trace step (R5)
    expect(result.appliedRules.map((r) => r.id)).toEqual(['X', 'A']);
    expect(result.breakdown.map((b) => b.ruleId)).toEqual(['A']);
    expect(result.skippedRules.map((s) => [s.rule.id, s.reason, s.detail])).toEqual([
      ['B', 'INHIBITED', 'inhibited by X@1'],
    ]);
  });

  it('supports dryRun mode (no snapshot saved)', async () => {
    const model = new StubModel('m', 100);
    const plugin = new StubPlugin('test', [model]);
    const adapter = new InMemorySnapshotAdapter();

    const engine = new PPEEngine({
      plugins: [plugin],
      dsls: [],
      snapshot: adapter,
      strict: true,
      dryRun: true,
    });

    const rules = [makeRule({ id: 'r1', model: 'm', params: {} })];
    const input = makeInput({ meta: { tenantId: 'tenant-1', effectiveDate: new Date() } });
    const result = await engine.evaluate(rules, input);
    expect(result.value).toBe(100);
    // In dryRun, snapshot adapter should not have been called
    expect(await adapter.exists('test-request-001')).toBe(false);
  });

  describe('malformed rules', () => {
    function engineWith(config: { strict?: boolean; onChecksumMismatch?: 'throw' | 'skip' } = {}) {
      return new PPEEngine({
        plugins: [new StubPlugin('test', [new StubModel('m', 100)])],
        dsls: [],
        strict: config.strict ?? false,
        ...(config.onChecksumMismatch ? { onChecksumMismatch: config.onChecksumMismatch } : {}),
      });
    }
    const skipping = (strict = false): PPEEngine =>
      engineWith({ onChecksumMismatch: 'skip', strict });
    const dated = makeInput({ meta: { tenantId: 't', effectiveDate: new Date('2024-06-01') } });

    it('throws a ValidationError with onChecksumMismatch: throw', async () => {
      const malformed = { ...makeRule({ id: 'r1', model: 'm' }), version: 1.5 };
      const engine = engineWith({ onChecksumMismatch: 'throw' });
      await expect(engine.evaluate([malformed], dated)).rejects.toThrow(ValidationError);
      await expect(engine.evaluate([malformed], dated)).rejects.toThrow(/Invalid rule r1@1\.5/);
    });

    it('makes a rule without checksum and one with a non-string checksum pending INVALID_RULE (skip mode)', async () => {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { checksum: _omit, ...absent } = makeRule({ id: 'absent', model: 'm' });
      const nonString = { ...makeRule({ id: 'num', model: 'm' }), checksum: 42 };
      const valid = makeRule({ id: 'ok', model: 'm' });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const given = [absent as any, nonString as any, valid];
      // by default the evaluation is refused
      await expect(engineWith().evaluate(given, dated)).rejects.toThrow(ValidationError);
      const result = await skipping().evaluate(given, dated);
      expect(result.appliedRules.map((r) => r.id)).toEqual(['ok']);
      expect(result.skippedRules).toEqual([]);
      expect(result.pendingRules.map((p) => [p.rule.id, p.reason])).toEqual([
        ['absent', 'ERROR'],
        ['num', 'ERROR'],
      ]);
      expect(result.pendingRules[0]!.detail).toMatch(
        /^INVALID_RULE: Invalid rule absent@1: .*checksum/,
      );
      expect(result.pendingRules[1]!.detail).toMatch(
        /^INVALID_RULE: Invalid rule num@1: .*checksum/,
      );
    });

    it('behaves the same in strict mode', async () => {
      const malformed = {
        ...makeRule({ id: 'bad', model: 'm' }),
        effectiveUntil: new Date('2023-01-01'),
      };
      const valid = makeRule({ id: 'ok', model: 'm' });
      const result = await skipping(true).evaluate([malformed, valid], dated);
      expect(result.appliedRules.map((r) => r.id)).toEqual(['ok']);
      expect(result.skippedRules).toEqual([]);
      expect(result.pendingRules).toHaveLength(1);
      expect(result.pendingRules[0]!.reason).toBe('ERROR');
      expect(result.pendingRules[0]!.detail).toMatch(/^INVALID_RULE: Invalid rule bad@1: .*window/);
    });
  });

  describe('typed outputs', () => {
    const RISK: OutputDeclaration = {
      type: 'enum',
      combine: 'highestPriority',
      values: ['low', 'high'],
    };
    const LIST: OutputDeclaration = { type: 'list', combine: 'union' };

    function engineWith(models: CalculationModel<OutputValue>[], dsls: DSLEvaluator[] = []) {
      return new PPEEngine({ plugins: [new StubPlugin('test', models)], dsls, strict: false });
    }

    it('combines every output by name and keeps value equal to outputs.value', async () => {
      const engine = engineWith([
        new StubModel('m', 0.1),
        new ValueModel('risk', RISK, { hi: 'high', lo: 'low' }),
        new ValueModel('obl', LIST, { o1: ['register'], o2: ['declare', 'register'] }),
      ]);
      const rules = [
        makeRule({ id: 'v1', model: 'm' }),
        makeRule({ id: 'v2', model: 'm' }),
        makeRule({ id: 'lo', model: 'risk', output: 'risk', priority: 100 }),
        makeRule({ id: 'hi', model: 'risk', output: 'risk', priority: 500 }),
        makeRule({ id: 'o1', model: 'obl', output: 'obligations', priority: 100 }),
        makeRule({ id: 'o2', model: 'obl', output: 'obligations', priority: 900 }),
      ];
      const result = await engine.evaluate(rules, makeInput());
      expect(result.outputs).toEqual({
        obligations: {
          name: 'obligations',
          type: 'list',
          combine: 'union',
          value: ['declare', 'register'],
          contributors: ['o2', 'o1'],
          status: 'determined',
          pending: [],
        },
        risk: {
          name: 'risk',
          type: 'enum',
          combine: 'highestPriority',
          value: 'high',
          contributors: ['hi'],
          status: 'determined',
          pending: [],
        },
        value: {
          name: 'value',
          type: 'number',
          combine: 'sum',
          value: 0.2,
          contributors: ['v1', 'v2'],
          status: 'determined',
          pending: [],
        },
      });
      expect(Object.keys(result.outputs)).toEqual(['obligations', 'risk', 'value']);
      expect(result.value).toBe(0.2);
      expect(result.appliedRules.map((r) => r.id)).toEqual(['o2', 'hi', 'lo', 'o1', 'v1', 'v2']);
    });

    it('gives value 0 and an empty value output when no rule feeds value', async () => {
      const engine = engineWith([new ValueModel('risk', RISK, { r: 'low' })]);
      const result = await engine.evaluate(
        [makeRule({ id: 'r', model: 'risk', output: 'risk' })],
        makeInput(),
      );
      expect(result.value).toBe(0);
      expect(result.outputs['value']).toEqual({
        name: 'value',
        type: 'number',
        combine: 'sum',
        value: 0,
        contributors: [],
        status: 'determined',
        pending: [],
      });
    });

    it('applies a short-circuit to its output only, naming its carrier as contributor', async () => {
      const engine = engineWith([
        new StubModel('m', 10),
        new ValueModel('risk', RISK, { lo: 'low' }),
      ]);
      const rules = [
        makeRule({
          id: 'X',
          model: EXCEPTION_MODEL,
          priority: 9000,
          exceptions: [{ kind: 'shortCircuit', output: 'risk', value: 'high' }],
        }),
        makeRule({ id: 'lo', model: 'risk', output: 'risk' }),
        makeRule({ id: 'v', model: 'm' }),
      ];
      const result = await engine.evaluate(rules, makeInput());
      expect(result.outputs['risk']).toEqual({
        name: 'risk',
        type: 'enum',
        combine: 'highestPriority',
        value: 'high',
        contributors: ['X'],
        status: 'determined',
        pending: [],
      });
      expect(result.value).toBe(10);
      expect(result.appliedRules.map((r) => r.id)).toEqual(['X', 'v']);
      expect(result.skippedRules.map((s) => [s.rule.id, s.reason, s.detail])).toEqual([
        ['lo', 'SHORT_CIRCUITED', 'output risk short-circuited by X@1'],
      ]);
      expect(result.trace.steps.map((s) => [s.ruleId, s.output, s.contribution])).toEqual([
        ['X', 'risk', 'high'],
        ['v', 'value', 10],
      ]);
    });

    it('excludes rules declaring one output differently, with both declarations in the detail', async () => {
      const engine = engineWith([
        new ValueModel('scored', RISK, { a: 'high' }),
        new ValueModel('labelled', { type: 'string', combine: 'highestPriority' }, { b: 'x' }),
      ]);
      const result = await engine.evaluate(
        [
          makeRule({ id: 'b', model: 'labelled', output: 'risk' }),
          makeRule({ id: 'a', model: 'scored', output: 'risk' }),
        ],
        makeInput(),
      );
      expect(result.outputs['risk']).toMatchObject({
        status: 'undetermined',
        pending: ['a', 'b'],
        contributors: [],
      });
      expect(result.outputs['risk']).not.toHaveProperty('value');
      expect(result.skippedRules).toEqual([]);
      expect(result.pendingRules.map((p) => [p.rule.id, p.reason, p.detail, p.missing])).toEqual([
        [
          'a',
          'ERROR',
          'OUTPUT_MISMATCH: rules feeding output risk declare it differently: a@1 enum/highestPriority (low, high); b@1 string/highestPriority',
          [],
        ],
        [
          'b',
          'ERROR',
          'OUTPUT_MISMATCH: rules feeding output risk declare it differently: a@1 enum/highestPriority (low, high); b@1 string/highestPriority',
          [],
        ],
      ]);
    });

    it('refuses an overflowing amount instead of returning a partial decision', async () => {
      const plugin = new StubPlugin('test', [new StubModel('h', 1e308)]);
      const afterEvaluate = vi.fn((_input: EvaluationInput, _result: UnsealedResult) => undefined);
      const watcher: PPEPlugin = {
        name: 'watcher',
        version: '1.0.0',
        onInit: () => {},
        afterEvaluate,
      };
      const adapter = new InMemorySnapshotAdapter();
      const engine = new PPEEngine({
        plugins: [plugin, watcher],
        dsls: [],
        strict: false,
        snapshot: adapter,
      });
      const rules = [makeRule({ id: 'b', model: 'h' }), makeRule({ id: 'a', model: 'h' })];
      const input = makeInput();
      await expect(engine.evaluate(rules, input)).rejects.toThrow(OutputNotFiniteError);
      await expect(engine.evaluate(rules, input)).rejects.toThrow(
        'Output value is not a finite number; contributors: a, b',
      );
      expect(afterEvaluate).not.toHaveBeenCalled();
      expect(await adapter.exists(input.requestId)).toBe(false);
      // onError receives the engine error itself, once per failed evaluation.
      expect(plugin.errors).toHaveLength(2);
      expect(plugin.errors.every((e) => e instanceof OutputNotFiniteError)).toBe(true);
    });

    it('refuses an exact sum beyond a span of 1000 digits instead of a partial decision', async () => {
      const big = new ValueModel(
        'big',
        { type: 'decimal', combine: 'sum' },
        { a: `1${'0'.repeat(999)}`, b: '0.1' },
      );
      const plugin = new StubPlugin('test', [big]);
      const afterEvaluate = vi.fn((_input: EvaluationInput, _result: UnsealedResult) => undefined);
      const watcher: PPEPlugin = {
        name: 'watcher',
        version: '1.0.0',
        onInit: () => {},
        afterEvaluate,
      };
      const adapter = new InMemorySnapshotAdapter();
      const engine = new PPEEngine({
        plugins: [plugin, watcher],
        dsls: [],
        strict: false,
        snapshot: adapter,
      });
      const rules = [
        makeRule({ id: 'b', model: 'big', output: 'amount' }),
        makeRule({ id: 'a', model: 'big', output: 'amount' }),
      ];
      const input = makeInput();
      await expect(engine.evaluate(rules, input)).rejects.toThrow(DecimalPrecisionError);
      await expect(engine.evaluate(rules, input)).rejects.toThrow(
        'Output amount holds a decimal spanning more than 1000 digits: the decision is refused rather than rounded',
      );
      expect(afterEvaluate).not.toHaveBeenCalled();
      expect(await adapter.exists(input.requestId)).toBe(false);
      expect(plugin.errors).toHaveLength(2);
      expect(plugin.errors.every((e) => e instanceof DecimalPrecisionError)).toBe(true);
    });

    it('refuses a short-circuit beyond a span of 1000 digits instead of a partial decision', async () => {
      const amount = new ValueModel('amount', { type: 'decimal', combine: 'max' }, { a: '1' });
      const afterEvaluate = vi.fn((_input: EvaluationInput, _result: UnsealedResult) => undefined);
      const watcher: PPEPlugin = {
        name: 'watcher',
        version: '1.0.0',
        onInit: () => {},
        afterEvaluate,
      };
      const adapter = new InMemorySnapshotAdapter();
      const engine = new PPEEngine({
        plugins: [new StubPlugin('test', [amount]), watcher],
        dsls: [],
        strict: false,
        snapshot: adapter,
      });
      const rules = [
        makeRule({
          id: 'X',
          model: EXCEPTION_MODEL,
          priority: 9000,
          exceptions: [{ kind: 'shortCircuit', output: 'amount', value: `1${'0'.repeat(999)}.1` }],
        }),
        makeRule({ id: 'a', model: 'amount', output: 'amount' }),
      ];
      const input = makeInput();
      await expect(engine.evaluate(rules, input)).rejects.toThrow(DecimalPrecisionError);
      expect(afterEvaluate).not.toHaveBeenCalled();
      expect(await adapter.exists(input.requestId)).toBe(false);
    });

    it('normalizes and rounds a short-circuit of a decimal output', async () => {
      const amount = new ValueModel(
        'amount',
        { type: 'decimal', combine: 'sum', rounding: { scale: 1, mode: 'halfEven' } },
        { a: '1' },
      );
      const engine = engineWith([amount]);
      const result = await engine.evaluate(
        [
          makeRule({
            id: 'X',
            model: EXCEPTION_MODEL,
            priority: 9000,
            exceptions: [{ kind: 'shortCircuit', output: 'amount', value: '0002.25' }],
          }),
          makeRule({ id: 'a', model: 'amount', output: 'amount' }),
        ],
        makeInput(),
      );
      expect(result.outputs['amount']).toEqual({
        name: 'amount',
        type: 'decimal',
        combine: 'sum',
        value: '2.2',
        contributors: ['X'],
        status: 'determined',
        pending: [],
      });
      expect(result.trace.steps.map((s) => [s.ruleId, s.contribution])).toEqual([['X', '2.25']]);
    });

    it('rethrows the engine error when onError itself fails', async () => {
      const failing: PPEPlugin = {
        name: 'failing',
        version: '1.0.0',
        onInit: (context) => context.modelRegistry.register(new StubModel('h', 1e308)),
        onError: () => {
          throw new Error('onError crash');
        },
      };
      const engine = new PPEEngine({ plugins: [failing], dsls: [], strict: false });
      const rules = [makeRule({ id: 'b', model: 'h' }), makeRule({ id: 'a', model: 'h' })];
      await expect(engine.evaluate(rules, makeInput())).rejects.toThrow(OutputNotFiniteError);
    });

    it('refuses at construction a plugin model with an invalid output declaration', () => {
      // Invalid on purpose: only JSON.parse builds it untyped.
      const bad = new ValueModel('bad', JSON.parse('{"type":"string","combine":"sum"}'), {});
      // The registry's refusal happens inside the plugin's `onInit`, so it reaches the caller as the
      // engine's PluginHookError holding the refusal, never as an error a plugin could have built.
      let error: unknown;
      try {
        engineWith([bad]);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(PluginHookError);
      expect(error).toMatchObject({ hook: 'onInit' });
      expect((error as PluginHookError).cause).toMatchObject({ name: 'InvalidModelError' });
    });

    it('keeps value a number: a rule feeding it with a boolean declaration is excluded', async () => {
      const engine = engineWith([
        new ValueModel('b', { type: 'boolean', combine: 'all' }, { a: true }),
      ]);
      const result = await engine.evaluate([makeRule({ id: 'a', model: 'b' })], makeInput());
      expect(result.value).toBeUndefined();
      expect(result.outputs['value']).toMatchObject({ status: 'undetermined', pending: ['a'] });
      expect(result.outputs['value']).not.toHaveProperty('value');
      expect(result.skippedRules).toEqual([]);
      expect(result.pendingRules.map((p) => [p.rule.id, p.reason])).toEqual([['a', 'ERROR']]);
      expect(result.pendingRules[0]?.detail).toMatch(/^OUTPUT_MISMATCH: /);
    });

    it('reports the missing facts and the filter diagnostics', async () => {
      const facts: DSLEvaluator = {
        dsl: 'facts',
        version: '1.0.0',
        evaluate: () => true,
        listVariables: (expression) => {
          if (expression === 'broken') throw new Error('cannot parse');
          return ['/amount', '/income/total', '/household/size'];
        },
      };
      const engine = engineWith([new StubModel('m', 1)], [facts]);
      const result = await engine.evaluate(
        [
          makeRule({ id: 'a', model: 'm', condition: { dsl: 'facts', value: 'ok' } }),
          makeRule({ id: 'b', model: 'm', condition: { dsl: 'facts', value: 'broken' } }),
        ],
        makeInput(),
      );
      expect(result.missingFacts).toEqual(['/household/size', '/income/total']);
      expect(result.diagnostics).toEqual([
        { source: 'engine', message: 'listVariables of facts for b@1 failed: cannot parse' },
      ]);
    });

    it('gives the same decision whatever the order of the rules', async () => {
      const engine = engineWith(
        [
          new StubModel('m', 0.1),
          new ValueModel('obl', LIST, { d1: ['b', 'a'], d2: ['z'], o: ['a', 'c'] }),
        ],
        [new StubDSL('never', false)],
      );
      const rules = [
        makeRule({
          id: 'X',
          model: EXCEPTION_MODEL,
          priority: 9000,
          exceptions: [{ kind: 'inhibit', targets: { ids: ['i'] } }],
        }),
        makeRule({ id: 'i', model: 'm' }),
        makeRule({
          id: 'd1',
          model: 'obl',
          output: 'obligations',
          dominanceGroup: 'g',
          priority: 500,
        }),
        makeRule({
          id: 'd2',
          model: 'obl',
          output: 'obligations',
          dominanceGroup: 'g',
          priority: 100,
        }),
        makeRule({ id: 'o', model: 'obl', output: 'obligations', priority: 500 }),
        makeRule({ id: 'no', model: 'm', condition: { dsl: 'never', value: null } }),
        makeRule({ id: 'v', model: 'm' }),
      ];
      const project = (r: UnsealedResult): unknown => ({
        outputs: r.outputs,
        outputNames: Object.keys(r.outputs),
        applied: r.appliedRules.map((x) => x.id),
        skipped: r.skippedRules.map((s) => [s.rule.id, s.reason, s.detail]),
        breakdown: r.breakdown.map((b) => [b.ruleId, b.output, b.contribution]),
        trace: r.trace.steps.map((s) => [s.ruleId, s.output, s.contribution]),
        missingFacts: r.missingFacts,
      });
      const expected = project(await engine.evaluate(rules, makeInput()));
      expect(expected).toEqual({
        outputs: {
          obligations: {
            name: 'obligations',
            type: 'list',
            combine: 'union',
            value: ['b', 'a', 'c'],
            contributors: ['d1', 'o'],
            status: 'determined',
            pending: [],
          },
          value: {
            name: 'value',
            type: 'number',
            combine: 'sum',
            value: 0.1,
            contributors: ['v'],
            status: 'determined',
            pending: [],
          },
        },
        outputNames: ['obligations', 'value'],
        applied: ['X', 'd1', 'o', 'v'],
        skipped: [
          ['d2', 'DOMINATED', 'dominated by d1@1 (priority 500) in group g'],
          ['i', 'INHIBITED', 'inhibited by X@1'],
          ['no', 'CONDITION_FALSE', 'condition evaluated to false'],
        ],
        breakdown: [
          ['d1', 'obligations', ['b', 'a']],
          ['o', 'obligations', ['a', 'c']],
          ['v', 'value', 0.1],
        ],
        trace: [
          ['d1', 'obligations', ['b', 'a']],
          ['o', 'obligations', ['a', 'c']],
          ['v', 'value', 0.1],
        ],
        missingFacts: [],
      });
      for (const order of permutations(rules)) {
        expect(project(await engine.evaluate(order, makeInput()))).toEqual(expected);
      }
    }, 30_000);
  });
});
