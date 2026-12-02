import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { buildSync } from 'esbuild';
import { PPEEngine } from '../../src/engine/PPEEngine.js';
import { copyCallerData } from '../../src/engine/callerCopy.js';
import { isErrorNamed } from '../../src/utils/brand.js';
import { frozenErrorCopy } from '../../src/utils/frozenCopy.js';
import { isArrayPrototype, isPlainPrototype } from '../../src/utils/plain.js';
import { MAX_CHAIN, ownData } from '../../src/utils/reflect.js';
import {
  CallbackError,
  EngineConfigError,
  EngineLimitError,
  PluginHookError,
  UnexpectedEngineError,
  SnapshotFailureError,
  ValidationError,
  DuplicateRequestError,
  hashParams,
  readsOf,
  ModelRegistry,
  DSLRegistry,
} from '../../src/index.js';
import { makeInput, makeRule, StubModel } from '../helpers.js';

const TRAPS = [
  'apply',
  'construct',
  'defineProperty',
  'deleteProperty',
  'get',
  'getOwnPropertyDescriptor',
  'getPrototypeOf',
  'has',
  'isExtensible',
  'ownKeys',
  'preventExtensions',
  'set',
  'setPrototypeOf',
] as const;

function recording<T extends object>(target: T, log: string[]): T {
  const handler: Record<string, unknown> = {};
  for (const trap of TRAPS) {
    handler[trap] = (...args: unknown[]) => {
      log.push(trap);
      return (Reflect as unknown as Record<string, (...a: unknown[]) => unknown>)[trap]?.(...args);
    };
  }
  return new Proxy(target, handler as ProxyHandler<T>);
}

/** An object `depth` levels above a recording Proxy on its prototype chain. */
const above = <T extends object>(target: T, depth: number, log: string[]): T => {
  let value: object = recording(target, log);
  for (let level = 0; level < depth; level += 1) value = Object.create(value) as object;
  return value as T;
};

const rejection = async (run: () => Promise<unknown>): Promise<unknown> =>
  run().then(
    () => undefined,
    (error: unknown) => error,
  );
const outcome = (run: () => unknown): unknown => {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
};

const host = (extra: Record<string, unknown> = {}) =>
  ({
    name: 'host',
    version: '1.0.0',
    onInit: (context: { modelRegistry: { register(m: StubModel): void } }) =>
      context.modelRegistry.register(new StubModel('tax', 10)),
    ...extra,
  }) as never;
const rules = () => [makeRule({ id: 'tax', model: 'tax' })];

/** The adapter's failure as the engine holds it: bounded text in `cause` (the message is fixed). */
const causeOf = (error: unknown): unknown =>
  (error as { cause?: { message?: unknown } }).cause?.message;

describe('AL2: the snapshot adapter answers through one gate, and then is never called', () => {
  const engineWith = (adapter: object, strict = true, onSnapshotError?: (e: unknown) => void) =>
    new PPEEngine({
      plugins: [host()],
      dsls: [],
      strict,
      snapshot: adapter as never,
      ...(onSnapshotError ? { onSnapshotError } : {}),
    });
  const input = () => makeInput({ meta: { tenantId: 't', effectiveDate: new Date('2025-01-01') } });

  it('a thenable answer of exists is refused, its then never read nor called', async () => {
    let runs = 0;
    const answers: unknown[] = [
      { then: () => void (runs += 1) },
      {
        get then(): unknown {
          runs += 1;
          return undefined;
        },
      },
      Object.create({ then: () => void (runs += 1) }) as object,
    ];
    for (const answer of answers) {
      const error = await rejection(() =>
        engineWith({ exists: () => answer, save: async () => 'id' }).evaluate(rules(), input()),
      );
      expect(error).toBeInstanceOf(SnapshotFailureError);
      expect(causeOf(error)).toBe('exists must return a native promise, not an object');
    }
    expect(runs).toBe(0);
  });

  it('a Proxy answer, a Promise subclass and a promise with own keys are refused, untouched', async () => {
    const log: string[] = [];
    let runs = 0;
    class Sub extends Promise<boolean> {
      static override get [Symbol.species](): PromiseConstructor {
        runs += 1;
        return Promise;
      }
    }
    const own = Object.assign(Promise.resolve(false), { extra: 1 });
    const cases: Array<[unknown, string]> = [
      [recording(Promise.resolve(false), log), 'exists must return a native promise, not a Proxy'],
      [Sub.resolve(false), 'exists must return a plain native promise: a subclass or own keys'],
      [own, 'exists must return a plain native promise: a subclass or own keys'],
      [false, 'exists must return a native promise, not a boolean'],
    ];
    for (const [answer, text] of cases) {
      const error = await rejection(() =>
        engineWith({ exists: () => answer, save: async () => 'id' }).evaluate(rules(), input()),
      );
      expect(error).toBeInstanceOf(SnapshotFailureError);
      expect(causeOf(error)).toBe(text);
    }
    expect(log).toEqual([]);
    expect(runs).toBe(0);
  });

  it('a native promise is adopted: true is a duplicate, a non-boolean is refused', async () => {
    const duplicate = await rejection(() =>
      engineWith({ exists: async () => true, save: async () => 'id' }).evaluate(rules(), input()),
    );
    expect(duplicate).toBeInstanceOf(DuplicateRequestError);
    const text = await rejection(() =>
      engineWith({ exists: async () => 'yes', save: async () => 'id' }).evaluate(rules(), input()),
    );
    expect(causeOf(text)).toBe('exists must resolve to true or false, not string');
    // A native promise cannot be fulfilled with a thenable (it adopts it, as the caller's own
    // code asked): what reaches the engine is a value, and an object is not a boolean.
    const object = await rejection(() =>
      engineWith({ exists: async () => ({ then: 1 }), save: async () => 'id' }).evaluate(
        rules(),
        input(),
      ),
    );
    expect(object).toBeInstanceOf(SnapshotFailureError);
    expect(causeOf(object)).toBe('exists must resolve to true or false, not object');
    const rejected = await rejection(() =>
      engineWith({
        exists: () => Promise.reject(new Error('down')),
        save: async () => 'id',
      }).evaluate(rules(), input()),
    );
    expect(rejected).toBeInstanceOf(SnapshotFailureError);
    expect(causeOf(rejected)).toBe('down');
  });

  it('a save answer goes through the same gate: strict fails, lenient tells onSnapshotError', async () => {
    let runs = 0;
    const thenable = { then: () => void (runs += 1) };
    const strict = await rejection(() =>
      engineWith({ exists: async () => false, save: () => thenable }).evaluate(rules(), input()),
    );
    expect(strict).toBeInstanceOf(SnapshotFailureError);
    expect(causeOf(strict)).toBe('save must return a native promise, not an object');
    const told: unknown[] = [];
    const result = await engineWith(
      { exists: async () => false, save: () => thenable },
      false,
      (error) => void told.push(error),
    ).evaluate(rules(), input());
    expect(result.requestId).toBe('test-request-001');
    expect(told).toHaveLength(1);
    expect(told[0]).toBeInstanceOf(SnapshotFailureError);
    expect(causeOf(told[0])).toBe('save must return a native promise, not an object');
    expect(runs).toBe(0);
  });

  it('the value save resolves with is checked: the snapshot id, a well-formed string of 1 to 256 characters', async () => {
    const cases: Array<[string, unknown, string]> = [
      ['undefined', undefined, 'save must resolve to the snapshot id, a string, not undefined'],
      ['null', null, 'save must resolve to the snapshot id, a string, not null'],
      ['a number', 7, 'save must resolve to the snapshot id, a string, not number'],
      ['an object', { id: 'x' }, 'save must resolve to the snapshot id, a string, not object'],
      ['an empty string', '', 'save must resolve to a non-empty snapshot id'],
      [
        'a 1 MB string',
        'a'.repeat(1_048_576),
        'save must resolve to a snapshot id of at most 256 characters, not 1048576',
      ],
      [
        '257 characters',
        'a'.repeat(257),
        'save must resolve to a snapshot id of at most 256 characters, not 257',
      ],
      ['a lone surrogate', 'id\ud800', 'save must resolve to a well-formed snapshot id'],
    ];
    for (const [what, value, reason] of cases) {
      const adapter = { exists: async () => false, save: async () => value };
      const strict = await rejection(() => engineWith(adapter).evaluate(rules(), input()));
      expect(strict, what).toBeInstanceOf(SnapshotFailureError);
      expect(causeOf(strict), what).toBe(reason);
      // Lenient: a save that failed, as the lenient rules say: onSnapshotError is told, once.
      const told: unknown[] = [];
      const result = await engineWith(adapter, false, (error) => void told.push(error)).evaluate(
        rules(),
        input(),
      );
      expect(result.requestId, what).toBe('test-request-001');
      expect(told, what).toHaveLength(1);
      // MR3: what onSnapshotError is told is the engine's own error, frozen, the reason as text.
      expect(told[0], what).toBeInstanceOf(SnapshotFailureError);
      expect(Object.isFrozen(told[0]), what).toBe(true);
      expect((told[0] as Error).message, what).toBe('Snapshot save failed');
      expect(causeOf(told[0]), what).toBe(reason);
    }
    // MR4: a value the copier refuses is named once, in the copier's words.
    for (const [what, value, reason] of [
      [
        'a String object',
        Object('id'),
        'save must resolve to the snapshot id: /snapshot/save must be a plain object',
      ],
      [
        'a Proxy',
        new Proxy({}, {}),
        'save must resolve to the snapshot id: /snapshot/save must not be a Proxy',
      ],
    ] as const) {
      const strict = await rejection(() =>
        engineWith({ exists: async () => false, save: async () => value }).evaluate(
          rules(),
          input(),
        ),
      );
      expect(causeOf(strict), what).toBe(reason);
    }
    // The bound is inclusive, and any well-formed id is the adapter's to choose.
    for (const id of ['a'.repeat(256), 'snap-1', 'é']) {
      const told: unknown[] = [];
      await engineWith(
        { exists: async () => false, save: async () => id },
        false,
        (error) => void told.push(error),
      ).evaluate(rules(), input());
      expect(told, id.slice(0, 8)).toEqual([]);
    }
  });

  it('the adapter is read once at construction: a Proxy on its chain is refused with no trap', () => {
    for (const depth of [1, 3]) {
      const log: string[] = [];
      const adapter = above({ exists: async () => false, save: async () => 'id' }, depth, log);
      const error = outcome(() => engineWith(adapter));
      expect(error).toBeInstanceOf(EngineConfigError);
      expect((error as EngineConfigError).path).toBe('/snapshot/exists');
      expect((error as EngineConfigError).reason).toBe('has a Proxy on its prototype chain');
      expect(log).toEqual([]);
    }
  });
});

describe('AL2: no unhandled rejection from an adapter answer, in a child process', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'al2-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('exit code 0 and empty stderr: exists, strict save and lenient save, each shape', () => {
    const bundle = join(dir, 'core.mjs');
    buildSync({
      entryPoints: [join(process.cwd(), 'src/index.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      outfile: bundle,
      logLevel: 'silent',
    });
    const script = join(dir, 'run.mjs');
    writeFileSync(
      script,
      `import { PPEEngine, computeRuleChecksum } from './core.mjs';
const model = { name: 'tax', version: '1.0.0', validateParams: () => ({ valid: true }), calculate: () => 1 };
const base = { id: 'tax', version: 1, model: 'tax', params: {}, priority: 1, effectiveFrom: '2024-01-01T00:00:00.000Z', effectiveUntil: null, tags: [] };
const rule = { ...base, checksum: computeRuleChecksum(base) };
const plugin = { name: 'host', version: '1.0.0', onInit: (c) => c.modelRegistry.register(model) };
// each rejected promise is made lazily: an engine that never calls then never makes it
const shapes = [
  () => ({ then: (_ok, no) => no(Promise.reject(new Error('x'))) }),
  () => new Promise((_ok, no) => no(Promise.reject(new Error('y')))),
  () => ({ then: (ok) => ok(Promise.reject(new Error('z'))) }),
];
let n = 0;
const outcomes = [];
for (const shape of shapes) {
  const adapters = [
    [{ exists: shape, save: async () => 'id' }, true],
    [{ exists: async () => false, save: shape }, true],
    [{ exists: async () => false, save: shape }, false],
  ];
  for (const [snapshot, strict] of adapters) {
    try {
      await new PPEEngine({ plugins: [plugin], dsls: [], strict, snapshot, onSnapshotError: () => undefined })
        .evaluate([rule], { requestId: 'r' + (n++), data: {}, meta: { tenantId: 't', effectiveDate: '2025-01-01' } });
      outcomes.push('resolved');
    } catch (e) { outcomes.push(e.name); }
  }
}
await new Promise((r) => setTimeout(r, 80));
console.log(JSON.stringify(outcomes));
`,
    );
    const run = spawnSync(process.execPath, [script], { encoding: 'utf8' });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    const outcomes = JSON.parse(run.stdout) as string[];
    // exists, strict save: refused; lenient save: resolved (onSnapshotError told).
    expect(outcomes).toEqual([
      'SnapshotFailureError',
      'SnapshotFailureError',
      'resolved',
      'SnapshotFailureError',
      'SnapshotFailureError',
      'resolved',
      'SnapshotFailureError',
      'SnapshotFailureError',
      'resolved',
    ]);
  });
});

describe('AL3: no prototype-chain walk runs a trap of a Proxy on the chain', () => {
  const depths = [1, 3];

  it('a derive answer, a derive throw and an onSnapshotError answer', async () => {
    for (const depth of depths) {
      const log: string[] = [];
      const answer = await rejection(() =>
        new PPEEngine({
          plugins: [host()],
          dsls: [],
          strict: false,
          inputSeed: { derive: () => above(new Uint8Array(32), depth, log) },
        }).evaluate(rules(), makeInput()),
      );
      expect(answer).toBeInstanceOf(CallbackError);
      expect((answer as Error).message).toBe(
        'callback inputSeed.derive failed: returned a value with a Proxy on its prototype chain',
      );
      const thrown = await rejection(() =>
        new PPEEngine({
          plugins: [host()],
          dsls: [],
          strict: false,
          inputSeed: {
            derive: () => {
              throw above(new Error('x'), depth, log);
            },
          },
        }).evaluate(rules(), makeInput()),
      );
      expect((thrown as Error).message).toBe('callback inputSeed.derive failed: (a Proxy)');
      const told = await rejection(() =>
        new PPEEngine({
          plugins: [host()],
          dsls: [],
          strict: false,
          snapshot: {
            exists: async () => false,
            save: async () => {
              throw new Error('disk');
            },
          } as never,
          onSnapshotError: () => above({}, depth, log) as never,
        }).evaluate(rules(), makeInput()),
      );
      expect(told).toBeInstanceOf(CallbackError);
      expect(log).toEqual([]);
    }
  });

  it('a hook, a model and an afterEvaluate answer', async () => {
    for (const depth of depths) {
      const log: string[] = [];
      const before = await rejection(() =>
        new PPEEngine({
          plugins: [
            host({
              beforeEvaluate: () => {
                throw above(new Error('x'), depth, log);
              },
            }),
          ],
          dsls: [],
          strict: false,
        }).evaluate(rules(), makeInput()),
      );
      expect(before).toBeInstanceOf(PluginHookError);
      expect((before as Error).message).toBe('plugin host beforeEvaluate failed: (a Proxy)');
      const after = await rejection(() =>
        new PPEEngine({
          plugins: [host({ afterEvaluate: () => above({ annotations: { a: 1 } }, depth, log) })],
          dsls: [],
          strict: false,
        }).evaluate(rules(), makeInput()),
      );
      expect(after).toBeInstanceOf(PluginHookError);
      expect((after as Error).message).toBe(
        'plugin host afterEvaluate failed: returned a value with a Proxy on its prototype chain',
      );

      const thrower = {
        name: 'thrower',
        version: '1.0.0',
        validateParams: () => ({ valid: true }),
        calculate: () => {
          throw above(new Error('x'), depth, log);
        },
      };
      // A model that throws fails the evaluation (an engine fault, not a rule's), as bounded text.
      const failed = await rejection(() =>
        new PPEEngine({
          plugins: [
            {
              name: 'host',
              version: '1.0.0',
              onInit: (c: { modelRegistry: { register(m: unknown): void } }) =>
                c.modelRegistry.register(thrower),
            } as never,
          ],
          dsls: [],
          strict: false,
        }).evaluate([makeRule({ id: 'x', model: 'thrower' })], makeInput()),
      );
      expect(failed).toBeInstanceOf(UnexpectedEngineError);
      expect(((failed as Error).cause as { message: string }).message).toBe('(a Proxy)');
      expect(log).toEqual([]);
    }
  });

  it('the brand, error-copy and plainness walks', () => {
    for (const depth of depths) {
      const log: string[] = [];
      const error = Object.setPrototypeOf(new Error('x'), above({}, depth - 1, log)) as Error;
      expect(isErrorNamed(error, 'Error')).toBe(false);
      expect(frozenErrorCopy(above({}, depth, log))).toBe('[object Object]');
      expect(frozenErrorCopy(recording(new Error('x'), log))).toBe('[a Proxy]');
      expect(isPlainPrototype(above({}, depth - 1, log))).toBe(false);
      expect(isArrayPrototype(above({}, depth - 1, log))).toBe(false);
      expect(log).toEqual([]);
    }
  });
});

describe('AL5: a Date is a plain Date or it is refused, with its path', () => {
  const at = (path: string, reason: string) => `${path} ${reason}`;
  const hostileDates = (): Array<[string, Date]> => {
    class Later extends Date {
      override getTime(): number {
        return 1;
      }
    }
    return [
      ['a non-enumerable own key', Object.defineProperty(new Date(0), 'k', { value: 1 })],
      ['an enumerable own key', Object.assign(new Date(0), { k: 1 })],
      ['a symbol key', Object.assign(new Date(0), { [Symbol('s')]: 1 })],
      ['a subclass', new Later(0)],
      ['a null prototype', Object.setPrototypeOf(new Date(0), null) as Date],
      [
        'a foreign prototype',
        Object.setPrototypeOf(new Date(0), Object.create(Date.prototype)) as Date,
      ],
      ['another realm', runInNewContext('new Date(0)') as Date],
    ];
  };

  it('in a helper: refused, never hashed', () => {
    const plain = hashParams({ d: new Date(0) });
    expect(typeof plain).toBe('string');
    for (const [what, date] of hostileDates()) {
      const error = outcome(() => hashParams({ d: date }));
      expect(error, what).toBeInstanceOf(ValidationError);
      expect((error as ValidationError).reasons[0], what).toBe(
        at('/hashParams/0/d', 'must be a plain Date: Date.prototype and no own key'),
      );
    }
  });

  it('in meta.effectiveDate: refused before any hook', async () => {
    let hooks = 0;
    const engine = new PPEEngine({
      plugins: [
        host({ beforeEvaluate: (i: unknown, r: unknown) => (hooks++, { input: i, rules: r }) }),
      ],
      dsls: [],
      strict: false,
    });
    for (const [what, date] of hostileDates()) {
      const error = await rejection(() =>
        engine.evaluate(rules(), makeInput({ meta: { tenantId: 't', effectiveDate: date } })),
      );
      expect(error, what).toBeInstanceOf(ValidationError);
      expect((error as ValidationError).reasons, what).toEqual([
        at('/meta/effectiveDate', 'must be a plain Date: Date.prototype and no own key'),
      ]);
    }
    expect(hooks).toBe(0);
  });

  it('the copy holds its own Date, never the caller one', () => {
    const date = new Date(5);
    const copy = (copyCallerData({ d: date }, '/x') as { d: Date }).d;
    expect(copy).not.toBe(date);
    expect(copy.getTime()).toBe(5);
  });
});

describe('AL5 and AL8: the caller-mode rules of the input, through evaluate (M13, M14, M18, M19)', () => {
  const engine = () => new PPEEngine({ plugins: [host()], dsls: [], strict: false });
  const refused = async (input: unknown): Promise<string[]> => {
    const error = await rejection(() => engine().evaluate(rules(), input as never));
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).message).toBe('Invalid evaluation input');
    return [...(error as ValidationError).reasons];
  };

  it('M13: a list with an extra key', async () => {
    expect(await refused(makeInput({ data: { xs: Object.assign([1], { extra: 1 }) } }))).toEqual([
      '/data/xs/extra is an extra key: a list has its items and its length only',
    ]);
  });

  it('M14: a non-enumerable index', async () => {
    const xs = [1, 2];
    Object.defineProperty(xs, 1, { value: 2, enumerable: false });
    expect(await refused(makeInput({ data: { xs } }))).toEqual(['/data/xs/1 must be enumerable']);
  });

  it('M18: a Date with an own key in meta.effectiveDate', async () => {
    const date = Object.assign(new Date('2025-01-01'), { k: 1 });
    expect(await refused(makeInput({ meta: { tenantId: 't', effectiveDate: date } }))).toEqual([
      '/meta/effectiveDate must be a plain Date: Date.prototype and no own key',
    ]);
  });

  it('M19: an Array subclass', async () => {
    class Mine extends Array {}
    expect(await refused(makeInput({ data: { xs: Mine.of(1) } }))).toEqual([
      // Spec's words for the input (B5): an Array subclass is not a plain list.
      '/data/xs is not JSON: an object that is neither plain nor an array',
    ]);
  });

  it('the input itself: a class instance, an accessor, a symbol key, a Proxy', async () => {
    class Input {
      requestId = 'r';
      data = {};
      meta = { tenantId: 't' };
    }
    expect(await refused(new Input())).toEqual(['input must be a plain object']);
    expect(
      await refused(
        Object.defineProperty({ ...makeInput() }, 'requestId', {
          enumerable: true,
          get: () => 'r',
        }),
      ),
    ).toEqual(['/requestId must be a data property, not an accessor']);
    expect(await refused({ ...makeInput(), [Symbol('s')]: 1 })).toEqual([
      '/(symbol) is a symbol key (Symbol(s)), which is not allowed',
    ]);
    expect(await refused(recording({}, []))).toEqual(['input must not be a Proxy']);
  });
});

describe('AL8: one inbound copier', () => {
  it('rules and input reach no second caller reader: the caller mode is gone', () => {
    for (const file of [
      'src/input/copyInput.ts',
      'src/security/InputSanitizer.ts',
      'src/engine/pluginBoundary.ts',
      'src/engine/PPEEngine.ts',
      'src/engine/pluginPort.ts',
    ]) {
      const text = readFileSync(join(process.cwd(), file), 'utf8');
      expect(text, file).not.toMatch(/callerSide|countRules|callCaller|hasThenDescriptor/);
    }
  });

  it('a rule refusal is the copier own text, with the rules path', async () => {
    const engine = new PPEEngine({ plugins: [host()], dsls: [], strict: false });
    const rule = makeRule({ id: 'tax', model: 'tax' });
    const cases: Array<[unknown, string]> = [
      [{}, 'rules must be a list'],
      [
        Object.assign([rule], { extra: 1 }),
        'rules/extra is an extra key: a list has its items and its length only',
      ],
      [
        [Object.defineProperty({ ...rule }, 'id', { enumerable: true, get: () => 'x' })],
        'rules/0/id must be a data property, not an accessor',
      ],
      [
        [{ ...rule, params: { [Symbol('s')]: 1 } }],
        'rules/0/params/(symbol) is a symbol key (Symbol(s)), which is not allowed',
      ],
    ];
    for (const [given, reason] of cases) {
      const error = await rejection(() => engine.evaluate(given as never, makeInput()));
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as ValidationError).reasons).toEqual([reason]);
    }
  });

  it('a non-plain member of a rule still excludes only that rule (B12)', async () => {
    class Box {
      v = 1;
    }
    const result = await new PPEEngine({
      plugins: [host()],
      dsls: [],
      strict: false,
      onChecksumMismatch: 'skip',
    }).evaluate(
      [{ ...makeRule({ id: 'tax', model: 'tax' }), params: { b: new Box() } } as never],
      makeInput(),
    );
    expect(result.skippedRules).toEqual([]);
    expect(result.pendingRules[0]?.reason).toBe('ERROR');
    expect(result.pendingRules[0]?.detail).toBe(
      'INVALID_RULE: Invalid rule tax@1: /params/b is not a plain object: Box',
    );
  });
});

describe('MR1: a caller rule that is not a plain object, or a member that is not data (B12)', () => {
  const engine = (onChecksumMismatch: 'skip' | 'throw' = 'throw') =>
    new PPEEngine({ plugins: [host()], dsls: [], strict: false, onChecksumMismatch });
  const valid = () => makeRule({ id: 'tax', model: 'tax' });
  const roots: Array<[string, unknown, string]> = [
    ['a function', () => 1, 'a function'],
    ['a symbol', Symbol('s'), 'a symbol'],
    ['a number', 5, 'a number'],
    ['a string', 'x', 'a string'],
    ['a boolean', true, 'a boolean'],
    ['a bigint', 1n, 'a bigint'],
    ['null', null, 'null'],
    ['undefined', undefined, 'undefined'],
    ['a list', [], 'a list'],
    ['a Date', new Date(0), 'a Date'],
    ['a class instance', new (class RuleCls {})(), 'RuleCls'],
    ['a Proxy', new Proxy({}, {}), 'a Proxy'],
  ];

  it.each(roots)(
    'a rule that is %s refuses the call, with its pointer',
    async (_what, root, kind) => {
      const error = await rejection(() => engine().evaluate([valid(), root] as never, makeInput()));
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as ValidationError).message).toBe('Invalid rules');
      expect((error as ValidationError).reasons).toEqual([
        `rules/1 is not a plain object: ${kind}`,
      ]);
    },
  );

  it.each([
    ['a function', () => 1],
    ['a symbol', Symbol('s')],
  ] as const)(
    'a member that is %s excludes only that rule, with its pointer',
    async (kind, member) => {
      const result = await engine('skip').evaluate(
        [{ ...makeRule({ id: 'bad', model: 'tax' }), params: { f: member } } as never, valid()],
        makeInput(),
      );
      expect(result.skippedRules).toEqual([]);
      expect(result.pendingRules.map((p) => [p.rule.id, p.reason, p.detail])).toEqual([
        [
          'bad',
          'ERROR',
          `INVALID_RULE: Invalid rule bad@1: /params/f is not a plain object: ${kind}`,
        ],
      ]);
      expect(result.appliedRules.map((rule) => rule.id)).toEqual(['tax']);
    },
  );

  it('in the input, a function and a symbol are still named in spec words (B5), each one', async () => {
    const error = await rejection(() =>
      engine().evaluate([valid()], makeInput({ data: { f: () => 1, s: Symbol('q') } as never })),
    );
    expect((error as ValidationError).reasons).toEqual([
      '/data/f is not JSON: a function',
      '/data/s is not JSON: a symbol',
    ]);
  });
});

describe('the rest of the copier and the callbacks: each rule held by a test', () => {
  it('a cycle is refused with its path; a value shared by two members is not a cycle', () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic['self'] = cyclic;
    const error = outcome(() => hashParams(cyclic));
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).reasons).toEqual(['/hashParams/0/self is a cycle']);
    const shared = { k: 1 };
    expect(hashParams({ a: shared, b: shared })).toBe(hashParams({ a: { k: 1 }, b: { k: 1 } }));
  });

  it('a callback answer with an accessor then is refused as a thenable, its getter never run', async () => {
    let runs = 0;
    const answer = Object.defineProperty(new Uint8Array(32), 'then', {
      get: () => {
        runs += 1;
        return undefined;
      },
    });
    const error = await rejection(() =>
      new PPEEngine({
        plugins: [host()],
        dsls: [],
        strict: false,
        inputSeed: { derive: () => answer },
      }).evaluate(rules(), makeInput()),
    );
    expect(error).toBeInstanceOf(CallbackError);
    expect((error as Error).message).toBe(
      'callback inputSeed.derive failed: returned a thenable, which the contract of this callback does not allow',
    );
    expect(runs).toBe(0);
  });

  it('readsOf takes its three declared parameters: a fourth argument is never read', () => {
    const model = {
      name: 'm',
      version: '1.0.0',
      validateParams: () => ({ valid: true }),
      calculate: () => 0,
      listVariables: () => ['/data/a'],
    };
    const rule = makeRule({ id: 'r', model: 'm' });
    const log: string[] = [];
    const call = readsOf as unknown as (...args: unknown[]) => unknown;
    const withFourth = call(rule, undefined, model, recording({}, log));
    expect(log).toEqual([]);
    expect(withFourth).toEqual(readsOf(rule, undefined, model as never));
  });

  it('the rules of one evaluation share one copy budget: the copy stops at the rule past it', async () => {
    const engine = new PPEEngine({
      plugins: [host()],
      dsls: [],
      strict: false,
      limits: { maxRuleSetNodes: 60, maxRuleLeaves: 40 },
    });
    const params = { xs: Array.from({ length: 20 }, (_, index) => index) };
    const given = [1, 2, 3].map((n) => makeRule({ id: `r${n}`, model: 'tax', params }));
    const error = await rejection(() => engine.evaluate(given, makeInput()));
    expect(error).toBeInstanceOf(EngineLimitError);
    // The copier's count when the second rule is copied (the rule reader alone would say 80).
    expect((error as EngineLimitError).actual).toBe(62);
    expect((error as EngineLimitError).limit).toBe('maxRuleSetNodes');
  });

  it('the input copy stops at its own bounds, before a later member is read', async () => {
    // An accessor one level inside a later member: the copy, bounded, never reaches it.
    const later = { later: Object.defineProperty({}, 'z', { enumerable: true, get: () => 1 }) };
    const engine = (limits: Record<string, number>) =>
      new PPEEngine({ plugins: [host()], dsls: [], strict: false, limits });
    const wide = { xs: Array.from({ length: 50 }, (_, index) => index), ...later };
    const tooMany = await rejection(() =>
      engine({ maxInputLeaves: 10 }).evaluate(rules(), makeInput({ data: wide })),
    );
    expect(tooMany).toBeInstanceOf(EngineLimitError);
    expect((tooMany as EngineLimitError).limit).toBe('maxInputLeaves');
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let level = 0; level < 40; level += 1) deep = { deep };
    const tall = { deep, ...later };
    const tooDeep = await rejection(() =>
      engine({ maxInputDepth: 5 }).evaluate(rules(), makeInput({ data: tall })),
    );
    expect(tooDeep).toBeInstanceOf(EngineLimitError);
    expect((tooDeep as EngineLimitError).limit).toBe('maxInputDepth');
  });
});

describe('MR5: the exported registries hand out frozen descriptors only (B30, AD5)', () => {
  /** Every value reachable from `value`, deep-frozen and with no function: the descriptor is data. */
  const isFrozenData = (value: unknown): boolean => {
    if (typeof value === 'function') return false;
    if (typeof value !== 'object' || value === null) return true;
    if (!Object.isFrozen(value) || value instanceof Map) return false;
    return Object.values(value).every(isFrozenData);
  };

  it('ModelRegistry: get and getAll return frozen data, never the model nor a live Map', () => {
    const model = new StubModel('tax', 1);
    const registry = new ModelRegistry();
    registry.register(model);
    const one = registry.get('tax');
    expect(one).not.toBe(model);
    expect(isFrozenData(one)).toBe(true);
    expect((one as { name: string }).name).toBe('tax');
    const all = registry.getAll();
    expect(Array.isArray(all)).toBe(true);
    expect(isFrozenData(all)).toBe(true);
    expect(all).toEqual([one]);
  });

  it('DSLRegistry: get and getAll return frozen data, never the evaluator nor a live Map', () => {
    const evaluator = { dsl: 'd', version: '1.0.0', evaluate: () => true };
    const registry = new DSLRegistry();
    registry.register(evaluator);
    const one = registry.get('d');
    expect(one).not.toBe(evaluator);
    expect(isFrozenData(one)).toBe(true);
    expect(registry.get('none')).toBeUndefined();
    const all = registry.getAll();
    expect(Array.isArray(all)).toBe(true);
    expect(isFrozenData(all)).toBe(true);
    expect(all).toEqual([one]);
  });
});

describe('MR6: the rest of the walk and copy rules, each held by a test', () => {
  /** `value` with `levels` plain objects between it and the object that holds `key`. */
  const deepChain = <T extends object>(value: T, levels: number, key: string, held: unknown): T => {
    let top: object = { [key]: held };
    for (let level = 0; level < levels; level += 1) top = Object.create(top) as object;
    return Object.setPrototypeOf(value, top) as T;
  };

  it('a callback answer whose prototype chain is longer than the walk is refused, by name', async () => {
    let runs = 0;
    const answer = deepChain(new Uint8Array(32), MAX_CHAIN, 'then', () => void (runs += 1));
    const error = await rejection(() =>
      new PPEEngine({
        plugins: [host()],
        dsls: [],
        strict: false,
        inputSeed: { derive: () => answer },
      }).evaluate(rules(), makeInput()),
    );
    expect(error).toBeInstanceOf(CallbackError);
    expect((error as Error).message).toBe(
      'callback inputSeed.derive failed: returned a value whose prototype chain is too long',
    );
    expect(runs).toBe(0);
  });

  it('an adapter whose method is past the longest chain is refused at construction', () => {
    const adapter = deepChain({}, MAX_CHAIN, 'exists', async () => false);
    Object.defineProperty(adapter, 'save', { value: async () => 'id', enumerable: true });
    const error = outcome(
      () =>
        new PPEEngine({ plugins: [host()], dsls: [], strict: false, snapshot: adapter as never }),
    );
    expect(error).toBeInstanceOf(EngineConfigError);
    expect((error as EngineConfigError).path).toBe('/snapshot/exists');
    expect((error as EngineConfigError).reason).toBe('has a prototype chain too long');
  });

  it('a rule copy stops at its own bounds, before a later member is read', async () => {
    const later = { later: Object.defineProperty({}, 'z', { enumerable: true, get: () => 1 }) };
    const engine = (limits: Record<string, number>) =>
      new PPEEngine({ plugins: [host()], dsls: [], strict: false, limits });
    const rule = (params: object) => ({ ...makeRule({ id: 'tax', model: 'tax' }), params });
    const wide = await rejection(() =>
      engine({ maxRuleLeaves: 20 }).evaluate(
        [rule({ xs: Array.from({ length: 50 }, (_, index) => index), ...later })] as never,
        makeInput(),
      ),
    );
    expect(wide).toBeInstanceOf(EngineLimitError);
    expect((wide as EngineLimitError).limit).toBe('maxRuleLeaves');
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let level = 0; level < 40; level += 1) deep = { deep };
    const tall = await rejection(() =>
      engine({ maxInputDepth: 5 }).evaluate([rule({ deep, ...later })] as never, makeInput()),
    );
    expect(tall).toBeInstanceOf(EngineLimitError);
    expect((tall as EngineLimitError).limit).toBe('maxInputDepth');
  });

  it('a wide record past the node bound is refused before its members are read (MR7)', async () => {
    const data: Record<string, unknown> = {};
    for (let index = 0; index < 50; index += 1) data[`k${index}`] = index;
    Object.defineProperty(data, 'z', { enumerable: true, get: () => 1 });
    const error = await rejection(() =>
      new PPEEngine({
        plugins: [host()],
        dsls: [],
        strict: false,
        limits: { maxInputLeaves: 10 },
      }).evaluate(rules(), makeInput({ data })),
    );
    expect(error).toBeInstanceOf(EngineLimitError);
    expect((error as EngineLimitError).limit).toBe('maxInputLeaves');
  });

  it('the default depth bound of the copier: 256 levels below the root, not 257', () => {
    const nest = (levels: number): unknown => {
      let value: unknown = 1;
      for (let level = 0; level < levels; level += 1) value = { a: value };
      return value;
    };
    // `levels` objects: the deepest is at depth levels - 1.
    expect(() => copyCallerData(nest(257), '/x')).not.toThrow();
    const error = outcome(() => copyCallerData(nest(258), '/x'));
    expect(error).toBeInstanceOf(EngineConfigError);
    expect((error as EngineConfigError).reason).toBe('is nested too deeply');
  });

  it('a prototype named Object whose constructor holds another prototype is not plain', () => {
    const fake = Object.create(null) as object;
    const constructor = function Object(): void {};
    Object.defineProperty(fake, 'constructor', { value: constructor });
    expect(constructor.prototype).not.toBe(fake);
    expect(isPlainPrototype(fake)).toBe(false);
    const error = outcome(() => copyCallerData(Object.create(fake), '/x'));
    expect((error as EngineConfigError).reason).toBe('must be a plain object');
  });

  it('ownData asks a Proxy nothing', () => {
    const log: string[] = [];
    expect(ownData(recording({ x: 1 }, log), 'x')).toBeUndefined();
    expect(log).toEqual([]);
  });
});
