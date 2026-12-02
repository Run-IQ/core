import { EngineConfigError } from '../errors/EngineConfigError.js';
import { isEngineError } from '../errors/engineError.js';
import { clipText, hasLoneSurrogate } from '../utils/weight.js';
import { NotPlain, isArrayPrototype, isPlainPrototype } from '../utils/plain.js';
import { symbolText } from '../utils/symbolText.js';
import {
  DATE_PROTOTYPE,
  PROMISE_PROTOTYPE,
  apply,
  findOnChain,
  getOwnPropertyDescriptor,
  getPrototypeOf,
  isArray,
  isDate,
  isPromise,
  handleThrown,
  isProxy,
  newDate,
  ownData,
  ownKeys,
  thenOf,
  timeOf,
} from '../utils/reflect.js';
import type { Snapshot } from '../types/snapshot.js';
import { breach, describeFault, faultFrom, faultOf, reading } from './pluginPort.js';

// The caller boundary (AJ structural ruling, AL8): every value a caller hands the engine crosses
// this module, and only this module, before any other code reads it.
// - `copyCallerValue` and `copyCallerData` are the ONE inbound copier: constructor options,
//   `limits`, `timeout`, `inputSeed`, `plugins` and `dsls` (by index), the `rules` and the `input`
//   of `evaluate`, its options, every argument of the exported helpers and the list arguments of the
//   exported error classes.
// - `callCaller` calls a synchronous callback the caller gave (`onSnapshotError`,
//   `inputSeed.derive`) and checks its answer before anything reads it.
// - `captureAdapter` reads the snapshot adapter once and gates each of its answers.
// Every read goes through the built-ins captured in `utils/reflect.ts`, by descriptor; a Proxy is
// told by `util.types.isProxy`, at every step of a prototype chain, before anything asks it.

/** The shape a shallow copy expects. */
export type CallerShape =
  | { readonly kind: 'record'; readonly known?: readonly string[] | undefined }
  | {
      readonly kind: 'list';
      readonly max?: number | undefined;
      /** The error for a list longer than `max` (a named limit), instead of the refusal. */
      readonly tooMany?: ((length: number) => Error) | undefined;
    };

/** How a refusal is raised: by default an `EngineConfigError` with the path. */
export type Refuse = (path: string, reason: string) => Error;

const defaultRefuse: Refuse = (path, reason) => new EngineConfigError(path, reason);

const MAX_LIST = 100_000;
const MARK = '... [clipped]';

/** `path` followed by one key: the caller's key, clipped, so no path holds a megabyte of it. */
export function child(path: string, key: string): string {
  return `${path === '/' ? '' : path}/${clipText(key, 128, MARK)}`;
}

/** The own entries of a plain record, by descriptor: each data, enumerable, string-keyed. */
function readRecord(
  value: object,
  path: string,
  known: readonly string[] | undefined,
  refuse: Refuse,
  max: number,
  tooMany: (() => Error) | undefined,
): Array<[string, unknown]> {
  const entries: Array<[string, unknown]> = [];
  // The keys are counted before one descriptor is read (MR7): each one is at least one value of
  // the copy, so a record wider than the room left is refused at once, its members never read.
  const keys = ownKeys(value);
  if (keys.length > max) throw tooMany ? tooMany() : refuse(path, `has more than ${max} keys`);
  for (const key of keys) {
    // A symbol is described by `symbolText` (never its own `toString`, AL4).
    if (typeof key === 'symbol') {
      throw refuse(
        child(path, '(symbol)'),
        `is a symbol key (${symbolText(key)}), which is not allowed`,
      );
    }
    const where = child(path, key);
    const descriptor = getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined) continue;
    if (!('value' in descriptor)) throw refuse(where, 'must be a data property, not an accessor');
    if (descriptor.enumerable !== true) throw refuse(where, 'must be enumerable');
    if (known !== undefined && !known.includes(key)) throw refuse(where, 'unknown option');
    entries.push([key, descriptor.value as unknown]);
  }
  return entries;
}

/**
 * The items of a plain list, by descriptor: its `length` read once, at most `max` items, each an
 * own, data, enumerable index; a hole or any other own key is refused.
 */
function readList(
  value: object,
  path: string,
  max: number,
  refuse: Refuse,
  tooMany: ((length: number) => Error) | undefined,
): unknown[] {
  const length = ownData(value, 'length');
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) {
    throw refuse(path, 'has an invalid length');
  }
  if (length > max) throw tooMany ? tooMany(length) : refuse(path, `has more than ${max} items`);
  const items: unknown[] = [];
  for (let index = 0; index < length; index += 1) {
    const where = child(path, String(index));
    const descriptor = getOwnPropertyDescriptor(value, String(index));
    if (descriptor === undefined) throw refuse(where, 'is a hole: a list must be dense');
    if (!('value' in descriptor)) throw refuse(where, 'must be a data property, not an accessor');
    if (descriptor.enumerable !== true) throw refuse(where, 'must be enumerable');
    items.push(descriptor.value);
  }
  const keys = ownKeys(value);
  if (keys.length !== length + 1) {
    const extra = keys.find(
      (key) =>
        key !== 'length' &&
        !(typeof key === 'string' && /^(0|[1-9]\d*)$/.test(key) && Number(key) < length),
    );
    const name = typeof extra === 'symbol' ? symbolText(extra) : clipText(String(extra), 128, MARK);
    throw refuse(child(path, name), 'is an extra key: a list has its items and its length only');
  }
  return items;
}

/** The refusals the copier built with the `refuse` it was given: they pass through as they are. */
const REFUSED = new WeakSet<object>();

/** `refuse`, with each error it builds remembered as the copier's own refusal. */
function remembered(refuse: Refuse): Refuse {
  return (path, reason) => {
    const error = refuse(path, reason);
    REFUSED.add(error);
    return error;
  };
}

/**
 * What a throw inside the copier becomes: an engine error or a refusal the copier built passes
 * through unchanged; anything else is named, with the path, as bounded text.
 */
function named(error: unknown, path: string, refuse: Refuse): Error {
  handleThrown(error);
  if (isEngineError(error)) return error as Error;
  if (typeof error === 'object' && error !== null && REFUSED.has(error)) return error as Error;
  return refuse(path, `could not be read: ${describeFault(faultOf(error))}`);
}

/**
 * The shallow copier: a plain object (its own data members, by descriptor) or a plain list (its
 * items), for an argument whose members have their own checker. Plain is the one definition of
 * `@run-iq/spec` (B3): `Object.prototype` or `null` (of any realm) for a record, `Array.prototype`
 * (of any realm) for a list. A Proxy, an accessor, a class instance, an Array subclass, a symbol or
 * non-enumerable key, a hole, an extra list key or an unknown key is refused with its path.
 */
export function copyCallerValue(
  value: unknown,
  path: string,
  shape: { readonly kind: 'record'; readonly known?: readonly string[] | undefined },
  refuse?: Refuse,
): Record<string, unknown>;
export function copyCallerValue(
  value: unknown,
  path: string,
  shape: {
    readonly kind: 'list';
    readonly max?: number | undefined;
    readonly tooMany?: ((length: number) => Error) | undefined;
  },
  refuse?: Refuse,
): unknown[];
export function copyCallerValue(
  value: unknown,
  path: string,
  shape: CallerShape,
  given: Refuse = defaultRefuse,
): Record<string, unknown> | unknown[] {
  const refuse = remembered(given);
  try {
    if (typeof value !== 'object' || value === null) {
      throw refuse(path, shape.kind === 'list' ? 'must be a list' : 'must be an object');
    }
    if (isProxy(value)) throw refuse(path, 'must not be a Proxy');
    const prototype = getPrototypeOf(value);
    if (shape.kind === 'list') {
      if (!isArray(value)) throw refuse(path, 'must be a list');
      if (!isArrayPrototype(prototype)) throw refuse(path, 'must be a plain list');
      return readList(value, path, shape.max ?? MAX_LIST, refuse, shape.tooMany);
    }
    if (isArray(value)) throw refuse(path, 'must be an object');
    if (!isPlainPrototype(prototype)) throw refuse(path, 'must be a plain object');
    const copy = Object.create(null) as Record<string, unknown>;
    for (const [key, item] of readRecord(value, path, shape.known, refuse, MAX_LIST, undefined)) {
      copy[key] = item;
    }
    return copy;
  } catch (error) {
    handleThrown(error);
    throw named(error, path, refuse);
  }
}

/** The bounds and the policy of a deep copy. */
export interface DataOptions {
  /** Levels of objects below the root; past it, `tooDeep`. */
  readonly maxDepth?: number | undefined;
  /** Values copied, every one counted (scalars too); past it, `tooLarge`. */
  readonly maxNodes?: number | undefined;
  readonly tooDeep?: ((path: string) => Error) | undefined;
  readonly tooLarge?: ((path: string) => Error) | undefined;
  /**
   * What a value that is not plain data becomes: refused with its path (the default), or the
   * engine's `NotPlain` marker standing for its kind (a function or a symbol is handed on as it is,
   * never called nor read). The input (B5) and the rules (B12) of `evaluate` are copied marking:
   * their reader then names every such value with its pointer, in spec's words, and a rule with
   * one is excluded, with its pointer. A read that cannot be trusted (an accessor, a symbol or
   * non-enumerable key, a hole, an extra list key, a cycle, a bound) is refused either way.
   */
  readonly notPlain?: 'refuse' | 'mark' | undefined;
  /**
   * In marking mode, a function or a symbol below the root is handed on as it is, never called nor
   * read (the input, whose reader names it in spec's words); without it, it is marked (a rule).
   */
  readonly handOn?: boolean | undefined;
  /** In marking mode, the root itself is still refused when it is not plain (the input). */
  readonly refuseRoot?: boolean | undefined;
  /** In marking mode, a `Date` that is not plain is still refused with its path (the input, AL5). */
  readonly refuseDates?: boolean | undefined;
  /** A count shared by several copies (the rules of one evaluation). */
  readonly nodes?: { count: number } | undefined;
}

const MAX_COPY_DEPTH = 256;
const MAX_COPY_NODES = 2_000_000;
const PLAIN_DATE = 'must be a plain Date: Date.prototype and no own key';

/** The kind of a prototype, by descriptors, for a marker: its constructor's own name. */
function kindOf(prototype: object | null): string {
  if (prototype === null) return 'an object';
  const found = findOnChain(prototype, 'constructor');
  if (found.kind !== 'data' || typeof found.value !== 'function' || isProxy(found.value)) {
    return 'an object';
  }
  const name = ownData(found.value, 'name');
  return typeof name === 'string' && name !== '' ? clipText(name, 128, MARK) : 'an object';
}

/**
 * The deep copier, for structured data a caller hands the engine (the input and the rules of
 * `evaluate`, the arguments of the helpers): plain objects, plain lists, primitives and plain
 * `Date`s, copied by descriptor into a graph the engine owns, with a depth bound, a node bound and
 * no cycle. A `Date` is accepted only with the internal slot of a `Date` (the captured `getTime`),
 * the captured `Date.prototype` as its prototype and no own key at all (AL5); its copy is a new
 * `Date`. Nothing the caller holds is read again.
 */
export function copyCallerData(
  value: unknown,
  path: string,
  given: Refuse = defaultRefuse,
  options: DataOptions = {},
): unknown {
  const refuse = remembered(given);
  const maxDepth = options.maxDepth ?? MAX_COPY_DEPTH;
  const maxNodes = options.maxNodes ?? MAX_COPY_NODES;
  const tooDeep = options.tooDeep ?? ((where: string) => refuse(where, 'is nested too deeply'));
  const tooLarge = options.tooLarge ?? ((where: string) => refuse(where, 'is too large'));
  const mark = options.notPlain === 'mark';
  const state = options.nodes ?? { count: 0 };
  const ancestors = new Set<object>();
  const notPlain = (where: string, kind: string, reason: string, depth: number): NotPlain => {
    if (mark && !(depth === 0 && options.refuseRoot === true)) return new NotPlain(kind);
    throw refuse(where, reason);
  };
  const walk = (current: unknown, where: string, depth: number): unknown => {
    state.count += 1;
    if (state.count > maxNodes) throw tooLarge(where);
    if (typeof current === 'function' || typeof current === 'symbol') {
      // Never called, never read. The input hands it on (`handOn`), for its reader to name with its
      // pointer in spec's words (B5: a function is not JSON); a rule marks it, so that the rule is
      // excluded with its pointer (B12); otherwise it is refused here.
      if (mark && options.handOn === true && depth > 0) return current;
      return notPlain(where, `a ${typeof current}`, `a ${typeof current} is not data`, depth);
    }
    if (typeof current !== 'object' || current === null) return current;
    if (depth > maxDepth) throw tooDeep(where);
    if (isProxy(current)) return notPlain(where, 'a Proxy', 'must not be a Proxy', depth);
    if (ancestors.has(current)) throw refuse(where, 'is a cycle');
    const prototype = getPrototypeOf(current);
    if (isDate(current)) {
      if (prototype !== DATE_PROTOTYPE || ownKeys(current).length > 0) {
        if (options.refuseDates === true) throw refuse(where, PLAIN_DATE);
        return notPlain(where, 'a Date that is not plain', PLAIN_DATE, depth);
      }
      return newDate(timeOf(current));
    }
    ancestors.add(current);
    try {
      if (isArray(current)) {
        if (!isArrayPrototype(prototype)) {
          return notPlain(where, 'an Array subclass', 'must be a plain list', depth);
        }
        const items = readList(current, where, maxNodes - state.count, refuse, () =>
          tooLarge(where),
        );
        const out: unknown[] = [];
        for (let index = 0; index < items.length; index += 1) {
          out.push(walk(items[index], child(where, String(index)), depth + 1));
        }
        return out;
      }
      if (!isPlainPrototype(prototype)) {
        return notPlain(where, kindOf(prototype), 'must be a plain object', depth);
      }
      const entries = readRecord(current, where, undefined, refuse, maxNodes - state.count, () =>
        tooLarge(where),
      );
      for (const entry of entries) entry[1] = walk(entry[1], child(where, entry[0]), depth + 1);
      // Defined, never assigned: an own `__proto__` key stays a member, and no setter runs.
      return Object.fromEntries(entries);
    } finally {
      ancestors.delete(current);
    }
  };
  try {
    return walk(value, path, 0);
  } catch (error) {
    handleThrown(error);
    throw named(error, path, refuse);
  }
}

// ---------------------------------------------------------------------------------------------
// Answers of the caller's functions.

/**
 * A native promise the engine may adopt: the internal slot of a promise, the captured
 * `Promise.prototype` as its prototype and no own key, so that adopting it through the captured
 * `then` reads nothing of the caller's (its species is the intrinsic one). Not a Proxy.
 */
function isPlainPromise(value: unknown): value is object {
  return (
    typeof value === 'object' &&
    value !== null &&
    !isProxy(value) &&
    isPromise(value) &&
    getPrototypeOf(value) === PROMISE_PROTOTYPE &&
    ownKeys(value).length === 0
  );
}

/** A short name of what a value is, for a refusal (never a conversion of it). */
function kindOfValue(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'object' || typeof value === 'function') {
    return isProxy(value) ? 'a Proxy' : typeof value === 'object' ? 'an object' : 'a function';
  }
  return typeof value === 'undefined' ? 'undefined' : `a ${typeof value}`;
}

type Fn = (...args: never[]) => unknown;

/**
 * Calls a function the CALLER gave whose contract is synchronous (`onSnapshotError`,
 * `inputSeed.derive`). A throw is a fault, held as text. The answer is checked before anything
 * reads it: a Proxy, or a value with a Proxy on its prototype chain, is refused without a trap; a
 * native promise is refused (a plain one gets the captured no-op rejection handler first); a value
 * with a `then` (an own or inherited data function, or an accessor, told by descriptors and never
 * read) is refused as a thenable and never called.
 */
export function callCaller(fn: Fn, thisArg: unknown, args: unknown[]): unknown {
  return reading(() => {
    let result: unknown;
    try {
      result = apply(fn, thisArg, args);
    } catch (error) {
      // A rejected native promise thrown as it is: handled first, never left unhandled (MR2).
      handleThrown(error);
      throw faultFrom(error);
    }
    if ((typeof result !== 'object' || result === null) && typeof result !== 'function') {
      return result;
    }
    if (isProxy(result)) throw breach('returned a Proxy, which this callback may not return');
    if (isPromise(result)) {
      handleThrown(result);
      throw breach('returned a promise, which the contract of this callback does not allow');
    }
    const then = findOnChain(result, 'then');
    if (then.kind === 'proxy') {
      throw breach('returned a value with a Proxy on its prototype chain');
    }
    if (then.kind === 'too long')
      throw breach('returned a value whose prototype chain is too long');
    if (then.kind === 'accessor' || (then.kind === 'data' && typeof then.value === 'function')) {
      throw breach('returned a thenable, which the contract of this callback does not allow');
    }
    return result;
  });
}

/**
 * Calls a function the CALLER gave whose contract is asynchronous (the snapshot adapter's
 * methods: `Promise<boolean>` and `Promise<string>`), and returns an engine promise that resolves
 * with a box holding the value, or rejects with the failure (what the function threw, what its
 * promise rejected with, or the engine's own refusal of a broken contract). The engine never awaits
 * the caller's value and never calls a `then` of it: the answer must be a plain native promise
 * (`isPlainPromise`), which gets the captured no-op rejection handler first and is then adopted
 * through the captured `then`; a value it settles with that is itself a plain native promise is
 * handled the same way. Anything else (a Proxy, a thenable, a subclass, a promise with own keys, a
 * value that is not a promise) is refused without being read.
 */
function callCallerAsync(
  fn: Fn,
  thisArg: unknown,
  args: unknown[],
  method: string,
): Promise<{ readonly value: unknown }> {
  return new Promise((resolve, reject) => {
    let result: unknown;
    try {
      result = apply(fn, thisArg, args);
    } catch (error) {
      // A rejected native promise thrown as it is: handled first, never left unhandled (MR2).
      handleThrown(error);
      reject(error);
      return;
    }
    if (!isPlainPromise(result)) {
      const plainKind =
        typeof result === 'object' && result !== null && !isProxy(result) && isPromise(result);
      reject(
        new TypeError(
          plainKind
            ? `${method} must return a plain native promise: a subclass or own keys`
            : `${method} must return a native promise, not ${kindOfValue(result)}`,
        ),
      );
      return;
    }
    // The rejection handler first (each layer of a rejected promise as the reason handled too),
    // then the adoption, both through the captured `then`.
    handleThrown(result);
    thenOf(
      result,
      (value) => {
        handleThrown(value);
        resolve(Object.freeze({ value }));
      },
      (reason) => {
        handleThrown(reason);
        reject(reason);
      },
    );
  });
}

/** The longest snapshot id an adapter's `save` may resolve with (a declared bound). */
export const MAX_SNAPSHOT_ID_LENGTH = 256;

/**
 * The value `save` resolves with is the id the adapter stored the snapshot under
 * (`ISnapshotAdapter.save(): Promise<string>`, the key of `get`). It crosses the inbound copier
 * like every value of the caller, then must be a well-formed string of 1 to
 * `MAX_SNAPSHOT_ID_LENGTH` characters: anything else is a failed save, named.
 */
function checkSnapshotId(value: unknown): void {
  const id = copyCallerData(value, '/snapshot/save', (path, reason) => {
    return new TypeError(`save must resolve to the snapshot id: ${path} ${reason}`);
  });
  if (typeof id !== 'string') {
    throw new TypeError(
      `save must resolve to the snapshot id, a string, not ${id === null ? 'null' : typeof id}`,
    );
  }
  if (id.length === 0) throw new TypeError('save must resolve to a non-empty snapshot id');
  if (id.length > MAX_SNAPSHOT_ID_LENGTH) {
    throw new TypeError(
      `save must resolve to a snapshot id of at most ${MAX_SNAPSHOT_ID_LENGTH} characters, not ${id.length}`,
    );
  }
  if (hasLoneSurrogate(id)) throw new TypeError('save must resolve to a well-formed snapshot id');
}

/** The snapshot adapter as the engine holds it: the captured functions, each answer gated. */
export interface CapturedAdapter {
  /** `true` or `false`, or a rejection with the adapter's failure (or the refusal of its answer). */
  exists(requestId: string): Promise<boolean>;
  /** Settles when the adapter's save did, with a valid snapshot id (`checkSnapshotId`). */
  save(snapshot: Snapshot): Promise<void>;
}

/** A data property that is a function, own or inherited, through the one chain walk. */
function dataFunction(source: object, key: string, path: string): Fn {
  const found = findOnChain(source, key);
  if (found.kind === 'proxy')
    throw new EngineConfigError(path, 'has a Proxy on its prototype chain');
  if (found.kind === 'too long')
    throw new EngineConfigError(path, 'has a prototype chain too long');
  if (found.kind === 'accessor') {
    throw new EngineConfigError(path, 'must be a data property, not an accessor');
  }
  if (found.kind !== 'data' || typeof found.value !== 'function') {
    throw new EngineConfigError(path, 'must be a function');
  }
  return found.value as Fn;
}

/**
 * The snapshot adapter is a class instance by design, so it is not copied; it crosses here, once:
 * a Proxy is refused, `exists` and `save` are captured by descriptor (own or inherited data
 * functions, an accessor or a Proxy on the chain refused, no trap run), and the engine keeps an
 * object of its own that calls those captured functions on the adapter and gates each answer
 * (`callCallerAsync`). The function checked is the function called, at every evaluation.
 */
export function captureAdapter(given: unknown): CapturedAdapter | undefined {
  if (given === undefined) return undefined;
  if (typeof given !== 'object' || given === null) {
    throw new EngineConfigError('/snapshot', 'must be an adapter object');
  }
  if (isProxy(given)) throw new EngineConfigError('/snapshot', 'must not be a Proxy');
  const exists = dataFunction(given, 'exists', '/snapshot/exists');
  const save = dataFunction(given, 'save', '/snapshot/save');
  return Object.freeze({
    exists: async (requestId: string): Promise<boolean> => {
      const { value } = await callCallerAsync(exists, given, [requestId], 'exists');
      // `true` or `false` only: an adapter that forgets its `return` must not switch the
      // protection against duplicate requests off by answering `undefined`.
      if (typeof value !== 'boolean') {
        throw new TypeError(
          `exists must resolve to true or false, not ${value === null ? 'null' : typeof value}`,
        );
      }
      return value;
    },
    save: async (snapshot: Snapshot): Promise<void> => {
      const { value } = await callCallerAsync(save, given, [snapshot], 'save');
      checkSnapshotId(value);
    },
  });
}
