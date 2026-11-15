import { types } from 'node:util';
import type { SpecError } from '@run-iq/spec';
import { findOnChain, isProxy } from './reflect.js';

/**
 * Tells what an error is without `instanceof` (which a subclass, a forged prototype or a patched
 * `Symbol.hasInstance` can satisfy): a native error by its internal slot (`util.types.isNativeError`),
 * and its `name` and `code` by data descriptors, own or inherited, never by `[[Get]]`, so no getter
 * and no trap of the thrown value runs. Used only on values that engine code or spec produced.
 */
function dataString(value: object, key: string): string | undefined {
  // The one chain walk (AL3): a Proxy on the chain answers nothing, and none of its traps runs.
  const found = findOnChain(value, key);
  return found.kind === 'data' && typeof found.value === 'string' ? found.value : undefined;
}

/** True for a native error whose `name` is `name` (`SpecError`, `RangeError`, `TypeError`). */
export function isErrorNamed(value: unknown, name: string): boolean {
  if (typeof value !== 'object' || value === null) return false;
  if (isProxy(value) || !types.isNativeError(value)) return false;
  return dataString(value, 'name') === name;
}

/** True for a spec error (`SpecError`), optionally of one `code`. */
export function isSpecError(value: unknown, code?: string): value is SpecError {
  if (!isErrorNamed(value, 'SpecError')) return false;
  return code === undefined || dataString(value as object, 'code') === code;
}
