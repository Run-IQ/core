import { ValidationError } from './ValidationError.js';
import { isEngineError } from './engineError.js';
import { describeThrown } from '../utils/values.js';
import { copyCallerData } from '../engine/callerCopy.js';
import { handleThrown } from '../utils/reflect.js';

/** A refusal of the copier, for an exported function: a `ValidationError` naming it. */
const refuseArgument = (name: string) => (path: string, reason: string) =>
  new ValidationError(`${name}: ${path} ${reason}`, [`${path} ${reason}`]);

/**
 * What a function the package exports throws, whatever went wrong inside: an error the engine
 * created is itself; anything else (a `TypeError` of a bad argument, a `SpecError`, a hostile
 * getter) is a `ValidationError` naming the function and holding the bounded text of the fault,
 * never the object (AI7). Identity, not `instanceof`, tells the engine's own.
 */
export function asExportError(name: string, error: unknown): Error {
  if (isEngineError(error)) return error as Error;
  const text = describeThrown(error);
  return new ValidationError(`${name}: ${text}`, [text]);
}

/**
 * `fn`, with every throw turned into an engine error (see `asExportError`). The function returned
 * takes exactly the parameters `fn` declares (its `length`): an argument past them is never read,
 * so no default parameter of the implementation (an internal one) can be reached by a caller. It is
 * a method, so `new` refuses it: a guarded export has one surface, the call.
 */
export function guard<F extends (...args: never[]) => unknown>(
  name: string,
  fn: F,
  /** Copy every argument through the inbound copier first (the data helpers), or these positions. */
  copyArgs: boolean | readonly number[] = false,
): F {
  const arity = fn.length;
  const holder = {
    [name](this: unknown, ...args: never[]): unknown {
      try {
        const given: unknown[] = [];
        for (let position = 0; position < arity; position += 1) {
          const argument: unknown = args[position];
          given.push(
            copyArgs === true || (copyArgs !== false && copyArgs.includes(position))
              ? copyCallerData(argument, `/${name}/${position}`, refuseArgument(name))
              : argument,
          );
        }
        return Reflect.apply(fn, this, given);
      } catch (error) {
        handleThrown(error);
        throw asExportError(name, error);
      }
    },
  };
  const guarded = holder[name] as (...args: never[]) => unknown;
  Object.defineProperty(guarded, 'name', { value: fn.name || name });
  // The arity of the implementation: the inventory of parameters is checked against it.
  Object.defineProperty(guarded, 'length', { value: arity });
  return guarded as unknown as F;
}
