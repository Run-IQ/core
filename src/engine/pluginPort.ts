import { symbolText } from '../utils/symbolText.js';
// The port to plugin code: the only place where the engine calls a function a plugin gave, and
// where it reads a thrown value. Everything made by plugin code is touched here, in the reader
// (`reading`), or once at registration (`registering`), and nowhere else. A test (a plugin whose
// every object is a Proxy that logs each trap) fails if the engine touches plugin data outside
// them.

import { types } from 'node:util';
import { raised } from './trust.js';
import { clipText } from '../utils/weight.js';
import { findOnChain, handleThrown, isProxy } from '../utils/reflect.js';

let readers = 0;
let registrations = 0;

/** True while the engine is reading or calling plugin data through the port. */
export function isReading(): boolean {
  return readers > 0;
}

/** True while a plugin, a model or a DSL is being registered (the one read of what it declares). */
export function isRegistering(): boolean {
  return registrations > 0;
}

/** Runs `fn` as the reader: an access to plugin data made inside it is the reader's. */
export function reading<T>(fn: () => T): T {
  readers += 1;
  try {
    return fn();
  } finally {
    readers -= 1;
  }
}

/** Runs `fn` as a registration: the one place a declaration of a plugin is read. */
export function registering<T>(fn: () => T): T {
  registrations += 1;
  try {
    return fn();
  } finally {
    registrations -= 1;
  }
}

/** What a plugin threw, held as text: no object of a plugin is kept. */
export interface PluginFault {
  /** At most 128 characters. */
  readonly name: string;
  /** At most 1 024 characters. */
  readonly message: string;
  /** At most 64 characters, when the thrown value had a string `code`. */
  readonly code?: string;
}

const MARKER = '... [clipped]';
/** `text` cut to `max` characters on a code point, with the marker, and well-formed. */
const clipped = (text: string, max: number): string => clipText(text, max, MARKER);

/** A text that came from plugin code, as the record may hold it: 1 024 characters, well-formed. */
export function clipFault(text: string): string {
  return clipped(text, 1024);
}

/** The text of each fault the port made. Not a property of the error: nothing reads it back from one. */
const FAULT_TEXT = new WeakMap<object, PluginFault>();

/**
 * An error the port raises for a fault of plugin code. Only the factories below make one that the
 * engine trusts: the constructor is not enough (a plugin that reaches this class builds an object
 * the engine does not know).
 */
export class PluginFaultError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PluginFaultError';
  }
}

/** A fault of plugin code, as text, raised by the engine in this call. */
export function faultError(fault: PluginFault): PluginFaultError {
  const frozen: PluginFault = Object.freeze({ ...fault });
  const error = new PluginFaultError(describeFault(frozen));
  FAULT_TEXT.set(error, frozen);
  return Object.freeze(raised(error));
}

/** The text of a fault the engine raised in this call; `undefined` for anything else. */
export function trustedFault(value: unknown): PluginFault | undefined {
  return isPluginFault(value) ? FAULT_TEXT.get(value) : undefined;
}

/** True only for a fault the engine raised in this call (never by class or by a field). */
export function isPluginFault(value: unknown): value is PluginFaultError {
  return typeof value === 'object' && value !== null && FAULT_TEXT.has(value);
}

/** A Proxy met on the prototype chain of a thrown value: the value is described by a fixed text. */
const PROXY_ON_CHAIN = Symbol('a Proxy on the chain');

/**
 * A text property of a thrown value, read by DESCRIPTOR through the one chain walk: an own or
 * inherited data property that holds a string. An accessor is never run (own or inherited), so no
 * getter of the caller or of a plugin executes while a failure is described; the inherited `name`
 * of a native error is still read (it is a data property of its prototype). A Proxy anywhere on the
 * chain is met before any of its traps can run (AL3).
 */
function property(
  value: object,
  key: string,
  max: number,
): string | undefined | typeof PROXY_ON_CHAIN {
  try {
    const found = findOnChain(value, key);
    if (found.kind === 'proxy') return PROXY_ON_CHAIN;
    return found.kind === 'data' && typeof found.value === 'string'
      ? clipped(found.value, max)
      : undefined;
  } catch (thrown) {
    handleThrown(thrown);
    return undefined;
  }
}

/**
 * Reduces a thrown value to text, read once: its `name` (128 characters), `message` (1 024) and,
 * when it has a string `code`, `code` (64), each cut on a code point with a visible marker. A
 * string is a message. Whatever its class or brand (an engine class included, a fault the engine
 * did not raise in this call included), a value thrown by plugin code is a plugin fault.
 */
export function faultOf(thrown: unknown): PluginFault {
  // Every thrown value the engine turns into text crosses here: a plain native promise is handled
  // first, whichever catch it came through (MR2).
  handleThrown(thrown);
  return reading((): PluginFault => {
    if (isPluginFault(thrown)) return FAULT_TEXT.get(thrown) as PluginFault;
    if (typeof thrown === 'string') return { name: 'Error', message: clipped(thrown, 1024) };
    if ((typeof thrown === 'object' && thrown !== null) || typeof thrown === 'function') {
      // A Proxy is described by a fixed text: none of its traps (descriptor, prototype) is run.
      // So is a value with a Proxy on its prototype chain (AL3).
      const proxied = { name: 'Error', message: '(a Proxy)' };
      if (isProxy(thrown)) return proxied;
      const name = property(thrown, 'name', 128);
      const message = property(thrown, 'message', 1024);
      const code = property(thrown, 'code', 64);
      if (name === PROXY_ON_CHAIN || message === PROXY_ON_CHAIN || code === PROXY_ON_CHAIN) {
        return proxied;
      }
      return code === undefined
        ? { name: name ?? 'Error', message: message ?? '' }
        : { name: name ?? 'Error', message: message ?? '', code };
    }
    let shown: string;
    try {
      // A symbol through the captured description getter: no `Symbol.prototype.toString` lookup.
      shown = typeof thrown === 'symbol' ? symbolText(thrown) : String(thrown);
    } catch (thrown) {
      handleThrown(thrown);
      shown = '(unprintable)';
    }
    return { name: 'Error', message: clipped(shown, 1024) };
  });
}

/** The fault of a thrown value, as an error the engine raised. */
export function faultFrom(thrown: unknown): PluginFaultError {
  return isPluginFault(thrown) ? thrown : faultError(faultOf(thrown));
}

/**
 * A refusal the engine raises while it checks what a plugin returned (a malformed result, a hole,
 * a field it may not change). Recorded as raised by the engine in this call.
 */
export class BoundaryError extends TypeError {}

/** A refusal raised by the engine, in this call. */
export function refusal(message: string): BoundaryError {
  // A text the engine writes is well-formed and bounded, whatever plugin key it quotes (B94).
  return Object.freeze(raised(new BoundaryError(clipFault(message))));
}

/** A fault that is not a throw: the contract of a callback was broken. */
export function breach(message: string): PluginFaultError {
  return faultError({ name: 'ContractError', message: clipped(message, 1024) });
}

// The breaches that were a promise returned where none is allowed: known by identity, never by text.
const PROMISE_BREACHES = new WeakSet<object>();

/** The breach of a callback that returned a promise. */
function promiseBreach(): PluginFaultError {
  const error = breach('returned a promise, which the contract of this callback does not allow');
  PROMISE_BREACHES.add(error);
  return error;
}

/** True only for the breach the engine raised for a returned promise (never by its text). */
export function isPromiseBreach(value: unknown): boolean {
  return typeof value === 'object' && value !== null && PROMISE_BREACHES.has(value);
}

/** The text of a fault, as one line: its message, or its name when it has none. */
export function describeFault(fault: PluginFault): string {
  return fault.message !== '' ? fault.message : fault.name;
}

type Fn = (...args: never[]) => unknown;

// The intrinsics the port adopts a promise with, captured when this module loads (before any
// plugin): never the `then` or the `constructor` of the value itself.
const promiseThen = Promise.prototype.then;

/**
 * The `then` of a thenable that is not a native promise. A plugin's own Proxy is plugin code and is
 * read as such, in the reader (B85). Otherwise the one chain walk (AL3): an own or inherited data
 * function; a Proxy further up the chain is never asked and is a breach, like an accessor `then`
 * (never run) and a chain too long.
 */
function thenOf(value: unknown): Fn | undefined {
  if ((typeof value !== 'object' || value === null) && typeof value !== 'function') {
    return undefined;
  }
  if (isProxy(value)) {
    const then: unknown = (value as { then?: unknown }).then;
    return typeof then === 'function' ? (then as Fn) : undefined;
  }
  const found = findOnChain(value, 'then');
  if (found.kind === 'proxy') throw breach('returned a value with a Proxy on its prototype chain');
  if (found.kind === 'accessor') throw breach('returned a value whose then is an accessor');
  if (found.kind === 'too long') throw breach('returned a value whose prototype chain is too long');
  return found.kind === 'data' && typeof found.value === 'function'
    ? (found.value as Fn)
    : undefined;
}

/**
 * Marks a promise or thenable a PLUGIN returned and the engine will not use as handled, so that its
 * rejection is never an unhandled one. A native promise (a subclass included) is handled through the
 * captured `Promise.prototype.then`, never its own `then`. A foreign thenable is handed a resolver
 * and a rejecter that both neutralize what they receive (a rejected promise, a thenable inside a
 * thenable), to a stated limit of `MAX_THENABLE_LAYERS` layers; past it, what is left is the
 * plugin's own (B85). The CALLER's values are never called: their callbacks cross `callerCopy.ts`.
 */
export const MAX_THENABLE_LAYERS = 64;

export function neutralize(value: unknown, depth = 0): void {
  reading(() => {
    // Each layer the same way, to the stated bound: a rejected promise as the reason of a rejected
    // promise is handled too (MR2).
    const next = (inner: unknown): void => {
      if (depth < MAX_THENABLE_LAYERS) neutralize(inner, depth + 1);
    };
    try {
      if (types.isPromise(value)) {
        Reflect.apply(promiseThen, value, [undefined, next]);
        return;
      }
      const then = thenOf(value);
      if (then !== undefined) Reflect.apply(then, value, [next, next]);
    } catch (thrown) {
      handleThrown(thrown);
      // A thenable whose `then` throws is already a fault; what it threw is handled the same way.
      // A Proxy over a promise cannot be reached.
      next(thrown);
    }
  });
}

/**
 * Calls a function whose contract is synchronous. A throw is a plugin fault; so is a thenable
 * (`returned a promise`), which is never awaited and whose rejection is handled. Whatever it
 * throws, an engine error included, is a fault: the engine tells a refused write by the slot of
 * the view scope, never by what was thrown.
 */
export function callSync(fn: Fn, thisArg: unknown, args: unknown[]): unknown {
  return reading(() => {
    let result: unknown;
    try {
      result = Reflect.apply(fn, thisArg, args);
    } catch (error) {
      handleThrown(error);
      // A rejected promise thrown as it is: handled first, every layer (MR2).
      neutralize(error);
      throw faultFrom(error);
    }
    let promising: boolean;
    try {
      promising = types.isPromise(result) || thenOf(result) !== undefined;
    } catch (error) {
      handleThrown(error);
      neutralize(error);
      throw faultFrom(error);
    }
    if (promising) {
      neutralize(result);
      throw promiseBreach();
    }
    return result;
  });
}

/**
 * Calls a function whose contract allows a promise (the hooks). The value, or the rejection, is
 * taken inside the reader, and a plugin's promise is never given to the engine's own promise
 * machinery: a native promise is adopted through the captured `Promise.prototype.then`, any other
 * thenable through its `then` called here, in the reader; the engine resolves with a box, and a
 * rejection is a fault. A promise found as the resolved value is handled too.
 */
export function callAsync(fn: Fn, thisArg: unknown, args: unknown[]): Promise<{ value: unknown }> {
  return new Promise((resolve, reject) => {
    const fail = (error: unknown): void => {
      // A promise given as the reason is handled too (a native one), then reduced to text.
      neutralize(error);
      reject(faultFrom(error));
    };
    const done = (value: unknown): void => {
      reading(() => {
        // A promise as a value is not one the engine will await: it is handled and left.
        neutralize(value);
      });
      resolve({ value });
    };
    reading(() => {
      let result: unknown;
      try {
        result = Reflect.apply(fn, thisArg, args);
      } catch (error) {
        handleThrown(error);
        fail(error);
        return;
      }
      try {
        if (types.isPromise(result)) {
          Reflect.apply(promiseThen, result, [done, fail]);
          return;
        }
        const then = thenOf(result);
        if (then === undefined) {
          resolve({ value: result });
          return;
        }
        Reflect.apply(then, result, [done, fail]);
      } catch (error) {
        handleThrown(error);
        fail(error);
      }
    });
  });
}

/**
 * A name the engine will keep for a plugin or a DSL: lower case, 1 to 128 characters, words of
 * letters and digits joined by one `.`, `_` or `-`.
 */
export const NAME_PATTERN = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;
/**
 * A name the engine will keep for a model: an optional scope `@scope/`, then the name of a plugin,
 * in lower case only (`flat-rate`, `@run-iq/exception`).
 */
export const MODEL_NAME_PATTERN =
  /^(?:@[a-z0-9]+(?:[._-][a-z0-9]+)*\/)?[a-z0-9]+(?:[._-][a-z0-9]+)*$/;
/** The official SemVer 2.0.0 expression. */
export const VERSION_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

/**
 * The identity of a plugin, a model or a DSL, read once at registration: a `name` (at most 128
 * characters, of the shape above) and a `version` (SemVer 2.0.0, at most 64 characters). The engine
 * keeps these copies and never reads them from the plugin again. Call inside `registering`. Throws
 * `TypeError` naming the field.
 */
export function readIdentity(
  source: object,
  kind: 'plugin' | 'model' | 'DSL',
  nameKey: 'name' | 'dsl',
): { name: string; version: string } {
  const read = (key: string): unknown => (source as Record<string, unknown>)[key];
  const name = read(nameKey);
  const fits =
    typeof name === 'string' &&
    name.length <= 128 &&
    (kind === 'model' ? MODEL_NAME_PATTERN.test(name) : NAME_PATTERN.test(name));
  if (!fits) {
    throw new TypeError(
      kind === 'model'
        ? `model ${nameKey} must be 1 to 128 characters: letters and digits, joined by single . _ or -`
        : `${kind} ${nameKey} must be 1 to 128 characters: lower-case letters and digits, joined by single . _ or -`,
    );
  }
  const version = read('version');
  if (typeof version !== 'string' || version.length > 64 || !VERSION_PATTERN.test(version)) {
    throw new TypeError(
      `${kind} ${name}: version must be a SemVer 2.0.0 string of at most 64 characters`,
    );
  }
  return { name, version };
}
