import { types } from 'node:util';

// The built-ins the boundary reads foreign values with, captured when this module loads (before any
// plugin): a later change to `Reflect`, `util.types`, `Date.prototype` or `Promise.prototype` does
// not change what the engine sees. None of them runs code of the value it is given, except through a
// Proxy, which every walk below tests first.

export const isProxy: (value: unknown) => boolean = types.isProxy;
export const isPromise: (value: unknown) => boolean = types.isPromise;
export const isDate: (value: unknown) => boolean = types.isDate;
export const getPrototypeOf = Reflect.getPrototypeOf;
export const getOwnPropertyDescriptor = Reflect.getOwnPropertyDescriptor;
export const ownKeys = Reflect.ownKeys;
export const apply = Reflect.apply;
export const isArray = Array.isArray;

export const OBJECT_PROTOTYPE: object = Object.prototype;
export const ARRAY_PROTOTYPE: object = Array.prototype;
export const DATE_PROTOTYPE: object = Date.prototype;
export const PROMISE_PROTOTYPE: object = Promise.prototype;

const DATE = Date;
const DATE_GET_TIME = Date.prototype.getTime;
const PROMISE_THEN = Promise.prototype.then;

/** The time of a genuine `Date` (its internal slot): throws for anything else. */
export function timeOf(date: object): number {
  return apply(DATE_GET_TIME, date, []) as number;
}

/** A new `Date` of the captured constructor (a faked or patched global `Date` is not used). */
export function newDate(time: number): Date {
  return new DATE(time);
}

/** `Promise.prototype.then`, as captured, on a promise the caller of this function checked. */
export function thenOf(
  promise: object,
  onFulfilled: ((value: unknown) => void) | undefined,
  onRejected: (reason: unknown) => void,
): void {
  apply(PROMISE_THEN, promise, [onFulfilled, onRejected]);
}

/** The most layers of rejected promises `handleThrown` follows (the plugin side's bound too). */
export const MAX_HANDLED_LAYERS = 64;

/**
 * Marks a value foreign code threw, or a promise rejected with, as handled when it is a plain
 * native promise (the internal slot of a promise, the captured `Promise.prototype` as its prototype,
 * no own key, not a Proxy): the captured `then` attaches a rejection handler that does the same to
 * the reason, up to `MAX_HANDLED_LAYERS` layers. Nothing of the value is read but its slot, its
 * prototype and its own keys, so no code of the caller or of a plugin runs. Anything else is left
 * as it is: a subclass or a thenable is its maker's own. Called first in every catch that receives
 * a value thrown by foreign code (MR2), so that no rejection reaches the host as an unhandled one.
 */
export function handleThrown(value: unknown, depth = 0): void {
  if (depth >= MAX_HANDLED_LAYERS) return;
  if (typeof value !== 'object' || value === null || isProxy(value) || !isPromise(value)) return;
  if (getPrototypeOf(value) !== PROMISE_PROTOTYPE || ownKeys(value).length !== 0) return;
  apply(PROMISE_THEN, value, [undefined, (reason: unknown) => handleThrown(reason, depth + 1)]);
}

/** What a walk of a prototype chain found for one key. */
export type Found =
  | { readonly kind: 'absent' }
  | { readonly kind: 'data'; readonly value: unknown }
  | { readonly kind: 'accessor' }
  /** A Proxy stands on the chain at or before the key: nothing past it was asked, no trap ran. */
  | { readonly kind: 'proxy' }
  | { readonly kind: 'too long' };

/** The longest prototype chain a walk follows. */
export const MAX_CHAIN = 64;

const ABSENT: Found = Object.freeze({ kind: 'absent' });
const ACCESSOR: Found = Object.freeze({ kind: 'accessor' });
const PROXY: Found = Object.freeze({ kind: 'proxy' });
const TOO_LONG: Found = Object.freeze({ kind: 'too long' });

/**
 * The one walk of a prototype chain (AL3): `key` looked for by descriptor, own then inherited,
 * through the captured `Reflect`. Every object on the chain is tested for a Proxy before it is asked
 * anything, so no trap runs and no accessor is ever called.
 */
export function findOnChain(value: object, key: PropertyKey): Found {
  let holder: object | null = value;
  for (let depth = 0; depth < MAX_CHAIN; depth += 1) {
    if (holder === null) return ABSENT;
    if (isProxy(holder)) return PROXY;
    const descriptor = getOwnPropertyDescriptor(holder, key);
    if (descriptor !== undefined) {
      return 'value' in descriptor
        ? { kind: 'data', value: descriptor.value as unknown }
        : ACCESSOR;
    }
    holder = getPrototypeOf(holder);
  }
  return TOO_LONG;
}

/** Whether `target` is on the prototype chain of `value` (`value` excluded), or a Proxy is met first. */
export function chainReaches(value: object, target: object): 'yes' | 'no' | 'proxy' {
  let holder: object | null = value;
  for (let depth = 0; depth < MAX_CHAIN; depth += 1) {
    if (holder === null) return 'no';
    if (isProxy(holder)) return 'proxy';
    holder = getPrototypeOf(holder);
    if (holder === target) return 'yes';
  }
  return 'no';
}

/** An own data property read by descriptor (`undefined` for an accessor, a Proxy or none). */
export function ownData(value: object, key: PropertyKey): unknown {
  if (isProxy(value)) return undefined;
  const descriptor = getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined;
}
