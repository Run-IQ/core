import { types } from 'node:util';
import { isEngineErrorPrototype } from '../errors/engineError.js';
import { clipText } from './weight.js';
import { chainReaches, findOnChain, handleThrown, isProxy, ownData } from './reflect.js';

/** Nodes of one copy; past it the rest is a marker. */
const MAX_NODES = 1000;
/** Characters of one string in a copy; a longer one is cut, with its length said. */
const MAX_TEXT = 1024;
/** Levels of one copy. */
const MAX_DEPTH = 16;

const INTRINSIC_ERRORS: ReadonlySet<unknown> = new Set([
  Error.prototype,
  TypeError.prototype,
  RangeError.prototype,
  SyntaxError.prototype,
  ReferenceError.prototype,
  EvalError.prototype,
  URIError.prototype,
]);

/**
 * True when `Error.prototype` is on the prototype chain: what `instanceof Error` would say for an
 * ordinary object, without consulting `Symbol.hasInstance` (a DOMException is no native error in
 * every Node version, but its chain leads to `Error.prototype`).
 */
function chainHasErrorPrototype(start: unknown): boolean {
  // The one chain walk (AL3): a Proxy on the chain is no error, decided before any trap can run.
  if (typeof start !== 'object' || start === null) return false;
  return start === Error.prototype || chainReaches(start, Error.prototype) === 'yes';
}

/**
 * `text` as it is, or cut to `MAX_TEXT` characters on a code point with its length. Always
 * well-formed: a lone surrogate is replaced, whatever the length, so that no text the engine
 * writes into a record or an error can hold one.
 */
export function clip(text: string): string {
  return clipText(text, MAX_TEXT, '... [clipped]');
}

interface State {
  nodes: number;
  readonly seen: Map<object, unknown>;
}

/**
 * An engine-owned, deep-frozen copy of a thrown value, for a plugin that is told of a failure and
 * for the `cause` of an error the caller receives. Nothing a plugin holds is kept:
 * - the copy is bounded (1 000 nodes, 16 levels, strings of at most 1 024 characters) and safe on
 *   cycles;
 * - an error keeps the prototype of the language's own error classes and of the engine's, and any
 *   other prototype becomes `Error.prototype`: no code of a plugin runs when the caller reads or
 *   prints it;
 * - `name`, `message` and `stack` are read once, as strings, into own data properties, so a getter
 *   or a later change to a prototype does not rewrite them;
 * - a function, a `Date`, a class instance and anything else that is not plain data is described
 *   by a string.
 */
export function frozenErrorCopy(value: unknown): unknown {
  return copy(value, 0, { nodes: 0, seen: new Map() });
}

function describe(value: object): string {
  try {
    // By descriptors, through the one chain walk: a Proxy on the chain names nothing (AL3).
    const found = findOnChain(value, 'constructor');
    const ctor = found.kind === 'data' ? found.value : undefined;
    const given = typeof ctor === 'function' ? ownData(ctor, 'name') : undefined;
    const name = typeof given === 'string' && given !== '' ? given : 'Object';
    return clip(`[object ${name}]`);
  } catch (thrown) {
    handleThrown(thrown);
    return '[unreadable]';
  }
}

function copy(value: unknown, depth: number, state: State): unknown {
  if (typeof value === 'string') return clip(value);
  if (typeof value === 'function') {
    let name = '';
    try {
      const given: unknown = ownData(value, 'name');
      if (typeof given === 'string') name = given;
    } catch (thrown) {
      handleThrown(thrown);
      // an unreadable name
    }
    return clip(`[Function: ${name}]`);
  }
  if (typeof value !== 'object' || value === null) return value;
  if (isProxy(value)) return '[a Proxy]';
  const known = state.seen.get(value);
  if (known !== undefined) return known;
  state.nodes += 1;
  if (state.nodes > MAX_NODES) return '[truncated]';
  if (depth > MAX_DEPTH) return '[too deep]';
  try {
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      state.seen.set(value, out);
      const length = Math.min(value.length, MAX_NODES);
      for (let index = 0; index < length; index += 1) {
        out.push(copy(value[index], depth + 1, state));
      }
      if (value.length > length) out.push('[truncated]');
      return Object.freeze(out);
    }
    const prototype: unknown = Object.getPrototypeOf(value);
    const isError = types.isNativeError(value) || chainHasErrorPrototype(prototype);
    const plain = prototype === null || prototype === Object.prototype;
    if (!isError && !plain) return describe(value);
    const keep = isError && (INTRINSIC_ERRORS.has(prototype) || isEngineErrorPrototype(prototype));
    const out: object = Object.create(
      isError ? (keep ? (prototype as object) : Error.prototype) : (prototype as object | null),
    );
    state.seen.set(value, out);
    const define = (key: string | symbol, item: unknown, enumerable: boolean): void => {
      Object.defineProperty(out, key, {
        value: item,
        enumerable,
        writable: false,
        configurable: false,
      });
    };
    if (isError) {
      // Read once, here: a getter answers once and a later change shows nowhere.
      for (const key of ['name', 'message', 'stack'] as const) {
        let item: unknown;
        try {
          // `stack` only as an own data string (an engine error has one, set when it was sealed):
          // never by `[[Get]]`, which would run a plugin's `Error.prepareStackTrace`.
          if (key === 'stack') {
            const own = Object.getOwnPropertyDescriptor(value, 'stack');
            item = own !== undefined && 'value' in own ? own.value : undefined;
          } else {
            // `name` and `message` through the one chain walk first: a Proxy on the chain is never
            // asked (AL3). Without one, read once (a getter of an engine error's class answers once).
            const found = findOnChain(value, key);
            item =
              found.kind === 'data'
                ? found.value
                : found.kind === 'accessor'
                  ? (value as unknown as Record<string, unknown>)[key]
                  : undefined;
          }
        } catch (thrown) {
          handleThrown(thrown);
          item = '[unreadable]';
        }
        if (typeof item === 'string') define(key, clip(item), false);
      }
    }
    for (const key of Reflect.ownKeys(value)) {
      if (isError && (key === 'name' || key === 'message' || key === 'stack')) continue;
      state.nodes += 1;
      if (state.nodes > MAX_NODES) {
        define('[truncated]', true, false);
        break;
      }
      const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || !('value' in descriptor)) continue;
      define(key, copy(descriptor.value, depth + 1, state), descriptor.enumerable === true);
    }
    return Object.freeze(out);
  } catch (thrown) {
    handleThrown(thrown);
    return '[unreadable]';
  }
}
