// One definition of "plain", the one of `@run-iq/spec` (`isPlainObject` in spec's `values.ts`):
// a non-list object whose prototype is `null`, or `Object.prototype` of this realm or of another.
// Core cannot import it (spec does not export it), so it is repeated here exactly, and a test
// holds the two together on the same cases. The engine decides plainness once per object, from
// one `Object.getPrototypeOf`, and never asks spec about the original. The prototype is foreign
// data: it is read through the captured built-ins, and a Proxy anywhere it would be asked is not
// plain, decided before any of its traps can run (AL3).

import {
  ARRAY_PROTOTYPE,
  handleThrown,
  OBJECT_PROTOTYPE,
  getOwnPropertyDescriptor,
  getPrototypeOf,
  DATE_PROTOTYPE,
  isDate,
  isProxy,
  ownData,
  ownKeys,
} from './reflect.js';

/** The function `proto.constructor` names, by own data descriptors only, when it is `name` of `proto`. */
function constructorNamed(proto: object, name: string): boolean {
  const ctor = ownData(proto, 'constructor');
  if (typeof ctor !== 'function' || isProxy(ctor)) return false;
  return ownData(ctor, 'name') === name && ownData(ctor, 'prototype') === proto;
}

/** True for `Object.prototype` of another realm (spec's `isForeignObjectPrototype`). */
function isForeignObjectPrototype(proto: unknown): boolean {
  if (proto === null || typeof proto !== 'object' || isProxy(proto)) return false;
  if (getPrototypeOf(proto) !== null) return false;
  // `Object.prototype` of a realm has no enumerable own key.
  for (const key of ownKeys(proto)) {
    if (typeof key === 'string' && getOwnPropertyDescriptor(proto, key)?.enumerable === true) {
      return false;
    }
  }
  return constructorNamed(proto, 'Object');
}

/** True when an object with this prototype is plain (and is not a list). */
export function isPlainPrototype(proto: unknown): boolean {
  return proto === null || proto === OBJECT_PROTOTYPE || isForeignObjectPrototype(proto);
}

/** True when a list with this prototype is a plain list: `Array.prototype` of this realm or another. */
export function isArrayPrototype(proto: unknown): boolean {
  if (proto === ARRAY_PROTOTYPE) return true;
  if (proto === null || typeof proto !== 'object' || isProxy(proto)) return false;
  return constructorNamed(proto, 'Array') && isForeignObjectPrototype(getPrototypeOf(proto));
}

/** True for a spec Date: its internal slot and this realm's Date.prototype, in one step. */
export function isDateObject(value: object): boolean {
  try {
    return isDate(value) && getPrototypeOf(value) === DATE_PROTOTYPE;
  } catch (thrown) {
    handleThrown(thrown);
    return false;
  }
}

/** The markers the engine made, by identity: never told by class or by a field. */
const MARKERS = new WeakSet<object>();

/**
 * What stands in the copy for an object that is not plain (a class instance, a `Map`, a typed
 * array, a Proxy that lies about its prototype): never the object itself. Spec refuses it
 * (`an object that is neither plain nor an array`), so the input or the rule is refused with its
 * pointer, and nothing the caller or a plugin holds reaches the engine.
 */
export class NotPlain {
  constructor(readonly description: string) {
    MARKERS.add(this);
    Object.freeze(this);
  }
}

/** The kind a marker the engine made stands for; `undefined` for any other value. */
export function markerKind(value: unknown): string | undefined {
  return typeof value === 'object' && value !== null && MARKERS.has(value)
    ? (value as NotPlain).description
    : undefined;
}
