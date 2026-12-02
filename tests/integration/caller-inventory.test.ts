import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'tsup';
import * as srcEntry from '../../src/index.js';
import { isEngineError } from '../../src/errors/engineError.js';

// AL1. The inventory of the caller boundary is GENERATED at run time from the package entry: every
// export, every constructor (the class itself and every constructor on its prototype chain), every
// static method, every method and accessor of every prototype on the chain (own and inherited,
// shadowed or not), up to the language's own intrinsics. Each surface found must be declared below,
// with its arity (equal to `length`, so a default or a rest parameter shows) and a treatment per
// parameter; then every parameter position, and two positions past the arity, is probed with
// hostile values while the other positions hold valid values. An undeclared surface, a stale
// declaration, a length that differs, a probe that runs a trap or a getter, or a refusal that is not
// a frozen engine error naming its path is a violation. It runs on the source entry and on the
// built package (tsup, ESM and CommonJS), and it is shown to catch each planted shape.

type Ns = Record<string, unknown>;
type Fn = (...args: unknown[]) => unknown;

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
      return (Reflect as unknown as Record<string, Fn>)[trap]?.(...args);
    };
  }
  return new Proxy(target, handler as ProxyHandler<T>);
}

interface Probe {
  readonly log: string[];
  readonly runs: { n: number };
}

/** What a copied parameter is given: each must be refused, named, with no trap and no getter run. */
function hostileValues({ log, runs }: Probe): Array<[string, unknown]> {
  class Klass {
    a = 1;
  }
  class Sub extends Array {}
  const getter = {
    enumerable: true,
    get(): string {
      runs.n += 1;
      return 'x';
    },
  };
  return [
    ['a Proxy over an object', recording({}, log)],
    ['a Proxy over a list', recording(['x'], log)],
    ['an object whose prototype is a Proxy', Object.create(recording({}, log)) as object],
    [
      'an object three levels above a Proxy',
      Object.create(Object.create(Object.create(recording({}, log)) as object) as object) as object,
    ],
    ['an accessor member', Object.defineProperty({}, 'a', getter)],
    ['an accessor element', Object.defineProperty([], 0, getter)],
    ['a list with an extra key', Object.assign(['x'], { extra: 1 })],
    ['an Array subclass', Sub.of('x')],
    ['a class instance', new Klass()],
  ];
}

/** What a thrown-value parameter (a cause) is given: described with no trap and no getter run. */
function hostileCauses(probe: Probe): Array<[string, unknown]> {
  const { log, runs } = probe;
  class Loud extends Error {
    override get message(): string {
      runs.n += 1;
      return 'loud';
    }
  }
  return [
    ...hostileValues(probe),
    ['an error over a Proxy', Object.create(recording(new Error('x'), log)) as object],
    ['an error with an inherited message getter', new Loud()],
    [
      'an error with an own message getter',
      Object.defineProperty(new Error('x'), 'message', {
        get(): string {
          runs.n += 1;
          return 'x';
        },
      }),
    ],
  ];
}

type Treatment =
  /** Crosses the inbound copier: refused, named at one of `where`. */
  | { readonly kind: 'copied'; readonly where: readonly string[] }
  /** A thrown value: described as bounded text, never read by `[[Get]]`, never refused. */
  | { readonly kind: 'cause' }
  /** A plugin object, read by the plugin port (its own inventory and hostile test). */
  | { readonly kind: 'plugin'; readonly why: string }
  /** Replaced by a fixed text, not refused: the ruling on this variant is asked. */
  | { readonly kind: 'fixed'; readonly why: string }
  /**
   * A predicate (PREDICATES, ruling of 15 November on `isUndetermined`): it answers `false` for any
   * value it does not recognise, a Proxy, an accessor or a foreign object included, never throws,
   * and runs no trap and no getter.
   */
  | { readonly kind: 'predicate' };

interface Signature {
  readonly arity: number;
  readonly params: readonly Treatment[];
  /** Valid arguments, one per position (`undefined` for an optional one). */
  readonly valid: (ns: Ns) => unknown[];
  /** For a method or an accessor: a valid receiver, and how a foreign receiver is met. */
  readonly receiver?: {
    readonly make: (ns: Ns) => object;
    /** `brand`: refused, named at `where`; `inert`: no trap, no getter, no raw error. */
    readonly kind: 'brand' | 'inert';
    readonly where?: readonly string[];
  };
}

type Declarations = Record<string, Signature | { readonly constant: true }>;

const copied = (...where: string[]): Treatment => ({ kind: 'copied', where });
const cause: Treatment = { kind: 'cause' };
const predicate: Treatment = { kind: 'predicate' };
const at = (cls: string, position: number): Treatment => copied(`/${cls}/argument${position}`);

const row = {
  id: 'r',
  version: 1,
  model: 'm',
  params: {},
  priority: 1,
  effectiveFrom: '2024-01-01T00:00:00.000Z',
  effectiveUntil: null,
  tags: [],
};
const ruleOf = (ns: Ns): Record<string, unknown> => ({
  ...row,
  checksum: (ns['computeRuleChecksum'] as Fn)(row),
});
const input = () => ({ requestId: 'req', data: { a: 1 }, meta: { tenantId: 't' } });
const model = {
  name: 'm',
  version: '1.0.0',
  validateParams: () => ({ valid: true }),
  calculate: () => 1,
};
const dsl = { dsl: 'd', version: '1.0.0', evaluate: () => true };
const host = {
  name: 'host',
  version: '1.0.0',
  onInit: (context: { modelRegistry: { register(m: unknown): void } }) =>
    context.modelRegistry.register(model),
};
const engineOf = (ns: Ns): object =>
  new (ns['PPEEngine'] as new (c: unknown) => object)({ plugins: [host], dsls: [], strict: false });
const modelRegistryOf = (ns: Ns): object => {
  const registry = new (ns['ModelRegistry'] as new () => { register(m: unknown): void })();
  registry.register(model);
  return registry;
};
const dslRegistryOf = (ns: Ns): object => {
  const registry = new (ns['DSLRegistry'] as new () => { register(d: unknown): void })();
  registry.register(dsl);
  return registry;
};

/** A function export whose every parameter crosses the copier, named `/<name>/<position>`. */
const helper = (name: string, valid: (ns: Ns) => unknown[]): Signature => {
  const sample = valid({ computeRuleChecksum: () => 'x', normalizeMeta: () => ({}) });
  return {
    arity: sample.length,
    params: sample.map((_, position) => copied(`/${name}/${position}`)),
    valid,
  };
};

const registryMethods = (cls: string, register: string): Declarations => {
  const make = cls === 'ModelRegistry' ? modelRegistryOf : dslRegistryOf;
  const name = cls === 'ModelRegistry' ? 'm' : 'd';
  const receiver = (method: string) => ({
    make,
    kind: 'brand' as const,
    where: [`${cls}.${method}`],
  });
  const byName = (method: string): Signature => ({
    arity: 1,
    params: [copied(`/${cls}.${method}/0`)],
    valid: () => [name],
    receiver: receiver(method),
  });
  const none = (method: string): Signature => ({
    arity: 0,
    params: [],
    valid: () => [],
    receiver: receiver(method),
  });
  return {
    [`new ${cls}`]: { arity: 0, params: [], valid: () => [] },
    [`${cls}#register`]: {
      arity: 1,
      params: [{ kind: 'plugin', why: register }],
      valid: () => [cls === 'ModelRegistry' ? { ...model, name: 'other' } : { ...dsl, dsl: 'e' }],
      receiver: receiver('register'),
    },
    [`${cls}#describe`]: byName('describe'),
    [`${cls}#get`]: byName('get'),
    [`${cls}#has`]: byName('has'),
    [`${cls}#describeAll`]: none('describeAll'),
    [`${cls}#getAll`]: none('getAll'),
    ...(cls === 'DSLRegistry' ? { [`${cls}#versions`]: none('versions') } : {}),
  };
};

/** Each error class constructor: its parameters, by the argument reader each one goes through. */
const errorClass = (cls: string, params: Treatment[], valid: unknown[]): Declarations => ({
  [`new ${cls}`]: { arity: params.length, params, valid: () => [...valid] },
});

const DECLARED: Declarations = {
  VERSION: { constant: true },
  DEFAULT_LIMITS: { constant: true },
  MAX_LISTED_POINTERS: { constant: true },
  ERROR_CAUSES: { constant: true },
  hydrateRule: helper('hydrateRule', (ns) => [ruleOf(ns)]),
  hydrateRules: helper('hydrateRules', (ns) => [[ruleOf(ns)]]),
  canonicalStringify: helper('canonicalStringify', () => [{ a: 1 }]),
  hashParams: helper('hashParams', () => [{ a: 1 }]),
  computeRuleChecksum: helper('computeRuleChecksum', () => [row]),
  resolveLimits: helper('resolveLimits', () => [{}]),
  normalizeMeta: helper('normalizeMeta', () => [{ tenantId: 't' }]),
  evaluationDate: helper('evaluationDate', (ns) => [
    (ns['normalizeMeta'] as Fn)({ tenantId: 't', effectiveDate: '2024-01-01' }),
  ]),
  formatPointer: helper('formatPointer', () => [['a']]),
  parsePointer: helper('parsePointer', () => ['/a']),
  buildContext: helper('buildContext', () => [
    { data: {}, dates: {}, dimensions: {} },
    { outputs: [] },
    undefined,
  ]),
  // A model builds it from its own data: both parameters are copied, a bad one is an engine error.
  undetermined: {
    arity: 2,
    params: [copied('/undetermined/0'), copied('/undetermined/1')],
    valid: () => [['/a'], 'because'],
  },
  // PREDICATES: false for anything it does not recognise, no trap, no getter, never a throw.
  isUndetermined: {
    arity: 1,
    params: [predicate],
    valid: (ns) => [(ns['undetermined'] as Fn)(['/a'])],
  },
  readsOf: {
    arity: 3,
    params: [
      copied('/readsOf/0'),
      { kind: 'plugin', why: 'the DSL is a plugin object, read by the port' },
      { kind: 'plugin', why: 'the model is a plugin object, read by the port' },
    ],
    valid: (ns) => [ruleOf(ns), undefined, undefined],
  },
  'new PPEEngine': {
    arity: 1,
    params: [copied('/')],
    valid: () => [{ plugins: [], dsls: [], strict: false }],
  },
  'PPEEngine#evaluate': {
    arity: 3,
    params: [copied('rules'), copied('input', '/'), copied('evaluate options')],
    valid: (ns) => [[ruleOf(ns)], input(), {}],
    receiver: { make: engineOf, kind: 'brand', where: ['PPEEngine.evaluate'] },
  },
  ...registryMethods('ModelRegistry', 'a model is a plugin object, read by the port'),
  ...registryMethods('DSLRegistry', 'an evaluator is a plugin object, read by the port'),
  'new PPEError': {
    arity: 2,
    params: [
      { kind: 'fixed', why: 'a message that is not a string is a fixed text (ruling asked)' },
      { kind: 'fixed', why: 'a code that is not a string is INVALID_ARGUMENT (ruling asked)' },
    ],
    valid: () => ['m', 'C'],
  },
  'get PPEError#onErrorFailures': {
    arity: 0,
    params: [],
    valid: () => [],
    receiver: {
      make: (ns) => new (ns['PPEError'] as new (...a: unknown[]) => object)('m', 'C'),
      kind: 'inert',
    },
  },
  ...errorClass(
    'EngineConfigError',
    [
      { kind: 'fixed', why: 'it cannot refuse with its own class: a fixed path and reason' },
      { kind: 'fixed', why: 'it cannot refuse with its own class: a fixed path and reason' },
    ],
    ['/p', 'r'],
  ),
  ...errorClass(
    'ValidationError',
    [at('ValidationError', 0), at('ValidationError', 1)],
    ['m', ['r']],
  ),
  ...errorClass('CallbackError', [at('CallbackError', 0), cause], ['cb', new Error('x')]),
  ...errorClass(
    'ChecksumMismatchError',
    [at('ChecksumMismatchError', 0), at('ChecksumMismatchError', 1)],
    ['r@1', undefined],
  ),
  ...errorClass(
    'DecimalPrecisionError',
    [at('DecimalPrecisionError', 0), at('DecimalPrecisionError', 1)],
    ['o', 1],
  ),
  ...errorClass('DSLEvaluationError', [at('DSLEvaluationError', 0), cause], ['d', new Error('x')]),
  ...errorClass('DSLNotFoundError', [at('DSLNotFoundError', 0)], ['d']),
  ...errorClass('DSLTimeoutError', [at('DSLTimeoutError', 0), at('DSLTimeoutError', 1)], ['d', 1]),
  ...errorClass('DuplicateRequestError', [at('DuplicateRequestError', 0)], ['r']),
  ...errorClass(
    'EngineLimitError',
    [0, 1, 2, 3, 4].map((position) => at('EngineLimitError', position)),
    ['maxRules', 1, 2, undefined, undefined],
  ),
  ...errorClass(
    'ExceptionPrecedenceError',
    [0, 1, 2, 3].map((position) => at('ExceptionPrecedenceError', position)),
    ['a', 'b', 'a@1', 'b@1'],
  ),
  ...errorClass('FrozenViewWriteError', [at('FrozenViewWriteError', 0)], ['k']),
  ...errorClass(
    'HookTimeoutError',
    [0, 1, 2].map((position) => at('HookTimeoutError', position)),
    ['p', 'beforeEvaluate', 1],
  ),
  ...errorClass(
    'InvalidModelError',
    [at('InvalidModelError', 0), at('InvalidModelError', 1)],
    ['m', ['i']],
  ),
  ...errorClass('ModelNotFoundError', [at('ModelNotFoundError', 0)], ['m']),
  ...errorClass(
    'OutputNotFiniteError',
    [at('OutputNotFiniteError', 0), at('OutputNotFiniteError', 1)],
    ['o', ['r@1']],
  ),
  ...errorClass('PipelineTimeoutError', [at('PipelineTimeoutError', 0)], [1]),
  ...errorClass(
    'PluginHookError',
    [at('PluginHookError', 0), at('PluginHookError', 1), cause],
    ['p', 'onInit', new Error('x')],
  ),
  ...errorClass(
    'RuleConflictError',
    [at('RuleConflictError', 0), at('RuleConflictError', 1)],
    [['a@1'], 1],
  ),
  ...errorClass(
    'SnapshotFailureError',
    [cause, at('SnapshotFailureError', 1)],
    [new Error('x'), 'save'],
  ),
  ...errorClass(
    'UnexpectedEngineError',
    [cause, at('UnexpectedEngineError', 1)],
    [new Error('x'), undefined],
  ),
  'UnexpectedEngineError.wrap': { arity: 1, params: [cause], valid: () => [new Error('x')] },
  'UnexpectedEngineError.foreign': { arity: 1, params: [cause], valid: () => [new Error('x')] },
};

// ---------------------------------------------------------------------------------------------
// The generator: what the entry offers at run time.

/** The language's own objects: the walk stops there (they are the platform, not the package). */
const INTRINSICS: ReadonlySet<unknown> = new Set([
  Object.prototype,
  Function.prototype,
  Error.prototype,
  Error,
  Array.prototype,
  Promise.prototype,
  null,
]);
/** Own keys every function has, which are not callable surfaces. */
const FUNCTION_KEYS = new Set<PropertyKey>(['length', 'name', 'prototype', 'caller', 'arguments']);

type Mode = 'call' | 'construct' | 'method' | 'getter' | 'setter';
interface Surface {
  readonly id: string;
  readonly fn: Fn;
  readonly mode: Mode;
}

const isClass = (fn: unknown): boolean =>
  typeof fn === 'function' && /^class[\s{]/.test(Function.prototype.toString.call(fn));
const isConstructor = (fn: Fn): boolean => {
  try {
    Reflect.construct(class {}, [], fn);
    return true;
  } catch {
    return false;
  }
};

/** Every callable surface the namespace offers, each function once, with a stable name. */
export function generate(ns: Ns): { surfaces: Surface[]; constants: string[] } {
  const exported = new Map<unknown, string>();
  for (const [name, value] of Object.entries(ns)) exported.set(value, name);
  const label = (ctor: unknown): string =>
    exported.get(ctor) ??
    `(internal ${typeof ctor === 'function' && typeof ctor.name === 'string' ? ctor.name : '?'})`;
  const seen = new Set<unknown>();
  const surfaces: Surface[] = [];
  const constants: string[] = [];
  const add = (id: string, fn: unknown, mode: Mode): void => {
    if (typeof fn !== 'function' || seen.has(fn)) return;
    seen.add(fn);
    surfaces.push({ id, fn: fn as Fn, mode });
  };
  for (const [name, value] of Object.entries(ns)) {
    if (typeof value !== 'function') {
      constants.push(name);
      continue;
    }
    const fn = value as Fn;
    if (!isClass(fn)) {
      add(name, fn, 'call');
      // A plain function that `new` accepts is a second surface: it must be declared too.
      if (isConstructor(fn)) surfaces.push({ id: `new ${name}`, fn, mode: 'construct' });
    } else add(`new ${name}`, fn, 'construct');
    // Statics, own and inherited, up to the intrinsics.
    for (let holder: unknown = fn; !INTRINSICS.has(holder) && typeof holder === 'function';) {
      for (const key of Reflect.ownKeys(holder)) {
        if (FUNCTION_KEYS.has(key)) continue;
        const d = Reflect.getOwnPropertyDescriptor(holder, key) as PropertyDescriptor;
        const id = `${label(holder)}.${String(key)}`;
        if ('value' in d) {
          if (typeof d.value === 'function')
            add(id, d.value, isClass(d.value) ? 'construct' : 'call');
        } else {
          add(`get ${id}`, d.get, 'call');
          add(`set ${id}`, d.set, 'call');
        }
      }
      holder = Reflect.getPrototypeOf(holder as object);
    }
    // Every prototype on the chain: its constructor, its methods and its accessors.
    const prototype = (
      Reflect.getOwnPropertyDescriptor(fn, 'prototype') as PropertyDescriptor | undefined
    )?.value as unknown;
    for (let holder = prototype; typeof holder === 'object' && !INTRINSICS.has(holder);) {
      const ctor = (
        Reflect.getOwnPropertyDescriptor(holder as object, 'constructor') as
          PropertyDescriptor | undefined
      )?.value as unknown;
      const owner = label(ctor);
      for (const key of Reflect.ownKeys(holder as object)) {
        const d = Reflect.getOwnPropertyDescriptor(holder as object, key) as PropertyDescriptor;
        if (key === 'constructor') {
          if (typeof d.value === 'function') add(`new ${owner}`, d.value, 'construct');
          continue;
        }
        const id = `${owner}#${String(key)}`;
        if ('value' in d) {
          if (typeof d.value === 'function') add(id, d.value, 'method');
        } else {
          add(`get ${id}`, d.get, 'getter');
          add(`set ${id}`, d.set, 'setter');
        }
      }
      holder = Reflect.getPrototypeOf(holder as object);
    }
  }
  return { surfaces, constants };
}

// ---------------------------------------------------------------------------------------------
// The probes.

interface Outcome {
  readonly threw: boolean;
  readonly value: unknown;
}

async function run(surface: Surface, receiver: unknown, args: unknown[]): Promise<Outcome> {
  try {
    let value: unknown;
    if (surface.mode === 'construct') value = Reflect.construct(surface.fn, args);
    else if (surface.mode === 'call') value = Reflect.apply(surface.fn, undefined, args);
    else value = Reflect.apply(surface.fn, receiver, args);
    if (value instanceof Promise) value = await value;
    return { threw: false, value };
  } catch (error) {
    return { threw: true, value: error };
  }
}

/** Where an engine error names its fault: its path, its first reason, or its message. */
function named(error: unknown): string {
  const e = error as { path?: unknown; reasons?: unknown; message?: unknown };
  if (typeof e.path === 'string') return e.path;
  if (Array.isArray(e.reasons) && typeof e.reasons[0] === 'string') return e.reasons[0];
  return typeof e.message === 'string' ? e.message : '';
}

export async function findViolations(
  ns: Ns,
  declared: Declarations,
  isEngine: (error: unknown) => boolean,
): Promise<string[]> {
  const violations: string[] = [];
  const { surfaces, constants } = generate(ns);
  const found = new Set<string>([...surfaces.map((s) => s.id), ...constants]);
  for (const id of Object.keys(declared)) {
    if (!found.has(id)) violations.push(`${id}: declared but not found (stale)`);
  }
  for (const name of constants) {
    const declaration = declared[name];
    if (declaration === undefined || !('constant' in declaration)) {
      violations.push(`${name}: undeclared export`);
      continue;
    }
    const value = ns[name];
    if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
      violations.push(`${name}: a constant that is not frozen`);
    }
  }
  const engineError = (value: unknown): boolean => isEngine(value) && Object.isFrozen(value);
  for (const surface of surfaces) {
    const declaration = declared[surface.id];
    if (declaration === undefined || 'constant' in declaration) {
      violations.push(`${surface.id}: undeclared surface`);
      continue;
    }
    const sig = declaration;
    if (surface.fn.length !== sig.arity || sig.params.length !== sig.arity) {
      violations.push(
        `${surface.id}: length ${surface.fn.length}, declared ${sig.arity} (a default or a rest parameter?)`,
      );
    }
    const needsReceiver =
      surface.mode === 'method' || surface.mode === 'getter' || surface.mode === 'setter';
    if (needsReceiver && sig.receiver === undefined) {
      violations.push(`${surface.id}: no receiver factory`);
      continue;
    }
    const receiver = sig.receiver?.make(ns);
    // The valid call succeeds: the probes below are refused for their hostile value, not by chance.
    const sane = await run(surface, receiver, sig.valid(ns));
    if (sane.threw) {
      violations.push(
        `${surface.id}: the valid call fails: ${String((sane.value as Error)?.message)}`,
      );
      continue;
    }
    // A foreign receiver.
    if (needsReceiver && sig.receiver !== undefined) {
      const probe: Probe = { log: [], runs: { n: 0 } };
      for (const [what, value] of hostileValues(probe)) {
        const out = await run(surface, value, sig.valid(ns));
        if (probe.log.length > 0 || probe.runs.n > 0) {
          violations.push(`${surface.id}: this = ${what} ran ${probe.log.join(',') || 'a getter'}`);
        } else if (sig.receiver.kind === 'brand') {
          if (!out.threw || !engineError(out.value)) {
            violations.push(`${surface.id}: this = ${what} not refused as a frozen engine error`);
          } else if (!(sig.receiver.where ?? []).some((w) => named(out.value).startsWith(w))) {
            violations.push(
              `${surface.id}: this = ${what} refused without its name: ${named(out.value)}`,
            );
          }
        } else if (out.threw && !engineError(out.value)) {
          violations.push(`${surface.id}: this = ${what} threw a raw error`);
        }
        probe.log.length = 0;
        probe.runs.n = 0;
      }
    }
    // Every position, and two past the arity.
    for (let position = 0; position < sig.arity + 2; position += 1) {
      const treatment: Treatment | undefined = sig.params[position];
      if (treatment?.kind === 'plugin') continue;
      const probe: Probe = { log: [], runs: { n: 0 } };
      if (treatment?.kind === 'predicate') {
        for (const [what, value] of hostileValues(probe)) {
          const args = sig.valid(ns);
          args[position] = value;
          const out = await run(surface, receiver, args);
          const where = `${surface.id} argument ${position} = ${what}`;
          if (probe.log.length > 0 || probe.runs.n > 0) {
            violations.push(`${where}: ran ${probe.log.join(',') || 'a getter'}`);
          } else if (out.threw) {
            violations.push(`${where}: a predicate threw`);
          } else if (out.value !== false) {
            violations.push(`${where}: a predicate answered ${String(out.value)}, not false`);
          }
          probe.log.length = 0;
          probe.runs.n = 0;
        }
        continue;
      }
      const values =
        treatment === undefined
          ? hostileValues(probe).slice(0, 5)
          : treatment.kind === 'copied'
            ? hostileValues(probe)
            : hostileCauses(probe);
      for (const [what, value] of values) {
        const args = sig.valid(ns);
        while (args.length < position) args.push(undefined);
        args[position] = value;
        const out = await run(surface, receiver, args);
        const where = `${surface.id} argument ${position} = ${what}`;
        if (probe.log.length > 0 || probe.runs.n > 0) {
          violations.push(`${where}: ran ${probe.log.join(',') || 'a getter'}`);
        } else if (treatment === undefined || treatment.kind !== 'copied') {
          // Past the arity, a cause, a fixed text: nothing runs, and no raw error comes out.
          if (out.threw && !engineError(out.value)) violations.push(`${where}: threw a raw error`);
          if (
            treatment !== undefined &&
            !out.threw &&
            surface.mode === 'construct' &&
            !engineError(out.value)
          ) {
            violations.push(`${where}: built something that is not a frozen engine error`);
          }
        } else if (!out.threw) {
          violations.push(`${where}: accepted`);
        } else if (!engineError(out.value)) {
          violations.push(`${where}: refused with a raw error`);
        } else if (!treatment.where.some((w) => named(out.value).startsWith(w))) {
          violations.push(`${where}: refused without its path: ${named(out.value)}`);
        }
        probe.log.length = 0;
        probe.runs.n = 0;
      }
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------------------------

const srcIsEngine = (error: unknown): boolean => isEngineError(error);
const builtIsEngine =
  (ns: Ns) =>
  (error: unknown): boolean =>
    error instanceof (ns['PPEError'] as new () => object);

describe('AL1: the generated inventory, on the source entry', () => {
  it('every surface is declared and every parameter holds: no violation', async () => {
    expect(await findViolations(srcEntry as unknown as Ns, DECLARED, srcIsEngine)).toEqual([]);
  });

  it('it enumerates the engine, the error classes, statics, accessors and constructors', () => {
    const ids = generate(srcEntry as unknown as Ns).surfaces.map((s) => s.id);
    for (const expected of [
      'new PPEEngine',
      'PPEEngine#evaluate',
      'new ValidationError',
      'new PPEError',
      'get PPEError#onErrorFailures',
      'UnexpectedEngineError.wrap',
      'ModelRegistry#get',
      'hashParams',
    ]) {
      expect(ids).toContain(expected);
    }
  });

  it('the engine has no runtime-public method but evaluate, and no own property', () => {
    const engine = engineOf(srcEntry as unknown as Ns);
    expect(Reflect.ownKeys(engine)).toEqual([]);
    expect(Reflect.ownKeys(srcEntry.PPEEngine.prototype).sort()).toEqual([
      'constructor',
      'evaluate',
    ]);
    for (const registry of [modelRegistryOf(srcEntry as never), dslRegistryOf(srcEntry as never)]) {
      expect(Reflect.ownKeys(registry)).toEqual([]);
      expect(Reflect.getPrototypeOf(Reflect.getPrototypeOf(registry) as object)).toBe(
        Object.prototype,
      );
    }
  });
});

describe('AL1: the generated inventory, on the built package (tsup, ESM and CommonJS)', () => {
  const outDir = join(process.cwd(), 'node_modules', `.inventory-dist-${process.pid}`);
  let esm: Ns;
  let cjs: Ns;
  beforeAll(async () => {
    mkdirSync(outDir, { recursive: true });
    await build({
      entry: { index: join(process.cwd(), 'src/index.ts') },
      format: ['esm', 'cjs'],
      outDir,
      dts: false,
      sourcemap: false,
      splitting: false,
      clean: true,
      silent: true,
      config: false,
    });
    esm = (await import(pathToFileURL(join(outDir, 'index.js')).href)) as Ns;
    cjs = createRequire(import.meta.url)(join(outDir, 'index.cjs')) as Ns;
  }, 120_000);
  afterAll(() => rmSync(outDir, { recursive: true, force: true }));

  it('ESM: the same exports as the source entry, and no violation', async () => {
    expect(Object.keys(esm).sort()).toEqual(Object.keys(srcEntry).sort());
    expect(await findViolations(esm, DECLARED, builtIsEngine(esm))).toEqual([]);
  });

  it('CommonJS: the same exports as the source entry, and no violation', async () => {
    expect(Object.keys(cjs).sort()).toEqual(Object.keys(srcEntry).sort());
    expect(await findViolations(cjs, DECLARED, builtIsEngine(cjs))).toEqual([]);
  });
});

describe('AL1: the generator catches each planted shape', () => {
  const src = srcEntry as unknown as Ns;
  const leak = (v: unknown): unknown => (v as { a: unknown }).a;
  const copiedAt = (id: string, arity: number, valid: unknown[]): Signature => ({
    arity,
    params: Array.from({ length: arity }, (_, position) => copied(`/${id}/${position}`)),
    valid: () => valid,
  });
  const planted = async (extra: Ns, declared: Declarations): Promise<string[]> =>
    findViolations({ ...src, ...extra }, { ...DECLARED, ...declared }, srcIsEngine);
  const probeFound = (violations: string[], id: string): boolean =>
    violations.some((v) => v.startsWith(`${id} argument`) || v.startsWith(`${id}: length`));

  it('1. a default parameter: its length shows it, and the probe runs its trap', async () => {
    const violations = await planted(
      { plantedDefault: (v: unknown = { a: 1 }) => leak(v) },
      { plantedDefault: copiedAt('plantedDefault', 1, [{}]) },
    );
    expect(violations).toContain(
      'plantedDefault: length 0, declared 1 (a default or a rest parameter?)',
    );
    expect(probeFound(violations, 'plantedDefault')).toBe(true);
    expect(violations.some((v) => v.startsWith('plantedDefault argument 0'))).toBe(true);
  });

  it('2. a rest parameter', async () => {
    const violations = await planted(
      { plantedRest: (...v: unknown[]) => leak(v[0]) },
      { plantedRest: copiedAt('plantedRest', 1, [{}]) },
    );
    expect(violations).toContain(
      'plantedRest: length 0, declared 1 (a default or a rest parameter?)',
    );
    expect(violations.some((v) => v.startsWith('plantedRest argument 0'))).toBe(true);
  });

  it('PREDICATES: a predicate that reads its argument, throws or answers true is caught', async () => {
    const declaration = {
      plantedPredicate: { arity: 1, params: [predicate], valid: () => [undefined] },
    };
    const reads = await planted(
      { plantedPredicate: (v: { a?: unknown } | undefined) => v?.a === 1 },
      declaration,
    );
    expect(reads.some((v) => v.startsWith('plantedPredicate argument 0'))).toBe(true);
    const throws = await planted(
      {
        plantedPredicate: (v: unknown) => {
          if (v !== undefined) throw new Error('boom');
          return false;
        },
      },
      declaration,
    );
    expect(throws.some((v) => v.includes('a predicate threw'))).toBe(true);
    const truthy = await planted({ plantedPredicate: () => true }, declaration);
    expect(truthy.some((v) => v.includes('not false'))).toBe(true);
    // a predicate that answers false and touches nothing is fine
    expect(await planted({ plantedPredicate: (v: unknown) => v === 'never' }, declaration)).toEqual(
      [],
    );
  });

  it('3. an export whose name ends in Error is probed like any other', async () => {
    const violations = await planted(
      { plantedError: (v: unknown) => leak(v) },
      { plantedError: copiedAt('plantedError', 1, [{}]) },
    );
    expect(violations.some((v) => v.startsWith('plantedError argument 0'))).toBe(true);
    expect(
      (await planted({ plantedError: (v: unknown) => leak(v) }, {})).some((v) =>
        v.startsWith('plantedError: undeclared'),
      ),
    ).toBe(true);
  });

  it('4. a class whose constructor copies and whose method does not', async () => {
    class PlantedStrict {
      constructor(v: unknown) {
        srcEntry.hashParams(v as never);
      }
      method(x: unknown): unknown {
        return leak(x);
      }
    }
    const violations = await planted(
      { PlantedStrict },
      {
        'new PlantedStrict': { arity: 1, params: [copied('/hashParams/0')], valid: () => [{}] },
        'PlantedStrict#method': {
          arity: 1,
          params: [copied('/PlantedStrict.method/0')],
          valid: () => [{}],
          receiver: { make: () => new PlantedStrict({}), kind: 'inert' },
        },
      },
    );
    expect(violations.some((v) => v.startsWith('PlantedStrict#method argument 0'))).toBe(true);
    expect(violations.some((v) => v.startsWith('new PlantedStrict'))).toBe(false);
  });

  it('5. an inherited method (and the constructor of a class not exported)', async () => {
    class Base {
      leak(x: unknown): unknown {
        return leak(x);
      }
    }
    class PlantedChild extends Base {}
    const undeclared = await planted(
      { PlantedChild },
      {
        'new PlantedChild': { arity: 0, params: [], valid: () => [] },
      },
    );
    expect(undeclared).toContain('(internal Base)#leak: undeclared surface');
    expect(undeclared).toContain('new (internal Base): undeclared surface');
    const probed = await planted(
      { PlantedChild },
      {
        'new PlantedChild': { arity: 0, params: [], valid: () => [] },
        'new (internal Base)': { arity: 0, params: [], valid: () => [] },
        '(internal Base)#leak': {
          arity: 1,
          params: [copied('/leak/0')],
          valid: () => [{}],
          receiver: { make: () => new PlantedChild(), kind: 'inert' },
        },
      },
    );
    expect(probed.some((v) => v.startsWith('(internal Base)#leak argument 0'))).toBe(true);
  });

  it('6. a second parameter behind a first that only a valid value passes', async () => {
    const violations = await planted(
      {
        plantedPair: (p: unknown, v: unknown) => {
          srcEntry.parsePointer(p as never);
          return leak(v);
        },
      },
      {
        plantedPair: {
          arity: 2,
          params: [copied('/parsePointer/0'), copied('/plantedPair/1')],
          valid: () => ['/a', {}],
        },
      },
    );
    expect(violations.some((v) => v.startsWith('plantedPair argument 1'))).toBe(true);
    expect(violations.some((v) => v.startsWith('plantedPair argument 0'))).toBe(false);
  });

  it('7. a static method', async () => {
    class PlantedStatic {
      static leak(x: unknown): unknown {
        return leak(x);
      }
    }
    const declaredClass = { arity: 0, params: [], valid: () => [] };
    expect(await planted({ PlantedStatic }, { 'new PlantedStatic': declaredClass })).toContain(
      'PlantedStatic.leak: undeclared surface',
    );
    const probed = await planted(
      { PlantedStatic },
      {
        'new PlantedStatic': declaredClass,
        'PlantedStatic.leak': copiedAt('PlantedStatic.leak', 1, [{}]),
      },
    );
    expect(probed.some((v) => v.startsWith('PlantedStatic.leak argument 0'))).toBe(true);
  });

  it('8. a new PPEEngine method', async () => {
    const prototype = srcEntry.PPEEngine.prototype as unknown as Record<string, unknown>;
    prototype['leak'] = function (x: unknown): unknown {
      return leak(x);
    };
    try {
      expect(await planted({}, {})).toContain('PPEEngine#leak: undeclared surface');
      const probed = await planted(
        {},
        {
          'PPEEngine#leak': {
            arity: 1,
            params: [copied('/PPEEngine.leak/0')],
            valid: () => [{}],
            receiver: { make: engineOf, kind: 'inert' },
          },
        },
      );
      expect(probed.some((v) => v.startsWith('PPEEngine#leak argument 0'))).toBe(true);
    } finally {
      delete prototype['leak'];
    }
  });

  it('a plain function that new accepts is a surface of its own', async () => {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    function plantedConstructible(this: unknown, v: unknown): void {}
    expect(
      await planted(
        { plantedConstructible },
        { plantedConstructible: copiedAt('plantedConstructible', 1, [{}]) },
      ),
    ).toContain('new plantedConstructible: undeclared surface');
  });

  it('a stale declaration is a violation', async () => {
    expect(await planted({}, { gone: copiedAt('gone', 1, [{}]) })).toContain(
      'gone: declared but not found (stale)',
    );
  });
});
