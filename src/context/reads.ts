import { ViewScope } from '../engine/frozenView.js';
import { EXCEPTION_MODEL, parsePointer } from '@run-iq/spec';
import type { JsonPointer } from '@run-iq/spec';
import type { CalculationModel } from '../types/model.js';
import type { DSLEvaluator } from '../types/dsl.js';
import type { OutputValue } from '../types/output.js';
import type { Rule } from '../types/rule.js';
import { describeValue } from '../utils/json.js';
import { describeThrown } from '../utils/values.js';
import { isolated } from '../engine/trust.js';
import { attributeLimit, isRaisedLimit } from '../errors/EngineLimitError.js';
import { clip } from '../utils/frozenCopy.js';
import { defaultCrossing, guarded, readBounded } from '../engine/pluginBoundary.js';
import { callSync } from '../engine/pluginPort.js';
import type { Crossing } from '../engine/pluginBoundary.js';
import { handleThrown } from '../utils/reflect.js';

/** Why a `listVariables` is not taken as it is (D-39, D-1). */
export interface ReadsProblem {
  /**
   * `failed`: it threw, or did not return a list; `non-pointer`: an item is not a JSON pointer;
   * `invalid-path`: an item is a pointer that names nothing to read (an empty or whole-output
   * path); `invalid-index`: an item has a `-` segment (D-1), a fault of the rule, not an unknown
   * read: the rule is pending `INVALID_RULE`.
   */
  readonly kind: 'failed' | 'non-pointer' | 'invalid-path' | 'invalid-index';
  /** The pointer a `invalid-index` problem names. */
  readonly pointer?: string;
  /** `listVariables of <dsl|model> for <id@version> ...`, ready for a diagnostic. */
  readonly message: string;
}

/** What a rule reads from the evaluation context. */
export interface Reads {
  /** The pointers read by the condition and by the model, in order of appearance, once each. */
  readonly pointers: string[];
  /** The pointers the model's `listVariables` named, a part of `pointers` (R41). */
  readonly modelPointers: string[];
  /**
   * The outputs among them, in order of appearance: the name after `$outputs`, `$bounds` or
   * `$selected` (one name, whichever of the three is read).
   */
  readonly outputs: string[];
  /**
   * True when every part of the rule that reads (the condition's DSL, the model) declared its
   * reads with a conforming `listVariables`. False for a missing `listVariables` and for any
   * problem: the rule then reads unknown things (D-39; the effect on its status is 9M1's).
   */
  readonly declared: boolean;
  /** Each way a `listVariables` did not conform; empty when it was absent or conforming. */
  readonly problems: ReadsProblem[];
}

/**
 * The most pointers one `listVariables` may return. A rule reads a handful of facts; the cap
 * keeps a hostile plugin from making the engine walk a list of any length (the list is refused
 * before one item is read).
 */
export const MAX_LISTED_POINTERS = 100_000;

/** The engine variables whose second segment names an output. */
const OUTPUT_VARIABLES: ReadonlySet<string> = new Set(['$outputs', '$bounds', '$selected']);

/**
 * What `rule` reads: the pointers of its condition (`dsl.listVariables(condition.value)`) and
 * of its model (`model.listVariables(params)`) joined. A source that conforms contributes all of
 * its pointers. A `listVariables` that throws or returns no list contributes nothing; an item
 * that is not a pointer, or that names nothing to read (`/a/-`), is left out and named; any of
 * these, like a DSL or model without `listVariables`, makes `declared` false. A rule without
 * condition does not ask the DSL. Pointers are kept as written: no index or Unicode
 * normalization (`/enfants/01/age` and `/enfants/1/age` are two facts).
 */
export function readsOf(
  rule: Rule,
  dsl: DSLEvaluator | undefined,
  model: CalculationModel<OutputValue> | undefined,
  crossing: Crossing = defaultCrossing(),
): Reads {
  // Exported, so a plugin can call it from a getter: what it raises is noted for no read in progress.
  return isolated(() => computeReads(rule, dsl, model, crossing, false));
}

/**
 * What the model of `rule` reads, asked again: the model's part of `readsOf` alone (the condition
 * is not asked). The engine uses it after a substitution, with the final params (D-33, R41).
 */
export function readsOfModel(
  rule: Rule,
  model: CalculationModel<OutputValue> | undefined,
  crossing: Crossing,
): Reads {
  return isolated(() => computeReads(rule, undefined, model, crossing, true));
}

/**
 * Calls `listVariables` of a plugin through the port: whatever it throws, an engine class
 * included, is a fault of the plugin, and a promise is a breach.
 */
function askListVariables(owner: { readonly listVariables?: unknown }, argument: unknown): unknown {
  const fn = guarded(() => owner.listVariables);
  if (fn === undefined) return undefined;
  if (typeof fn !== 'function') throw new TypeError('listVariables is not a function');
  // Cast justified: typeof fn === 'function' was checked; the call goes through the port.
  return callSync(fn as (...args: never[]) => unknown, owner, [argument]);
}

function computeReads(
  rule: Rule,
  dsl: DSLEvaluator | undefined,
  model: CalculationModel<OutputValue> | undefined,
  crossing: Crossing,
  modelOnly: boolean,
): Reads {
  const label = `${rule.id}@${rule.version}`;
  const pointers = new Set<JsonPointer>();
  const modelPointers = new Set<JsonPointer>();
  const outputs = new Set<string>();
  const problems: ReadsProblem[] = [];
  let declared = true;

  const problem = (
    kind: ReadsProblem['kind'],
    source: string,
    what: string,
    pointer?: string,
  ): void => {
    problems.push({
      kind,
      message: clip(`listVariables of ${source} for ${label} ${what}`),
      ...(pointer === undefined ? {} : { pointer }),
    });
    // An index `-` is the rule's fault, not an unknown read: it does not make the reads unknown.
    if (kind !== 'invalid-index') declared = false;
  };

  const collect = (
    source: string,
    ask: () => unknown,
    origin: string,
    scope: ViewScope,
    named?: Set<JsonPointer>,
  ): void => {
    let items: unknown[];
    try {
      // The answer crosses once, through the one reader: copied, bounded, its text weighed.
      const raw = ask();
      // The contract is an array: an iterable, an array-like or a Set is not a list, and a lazy
      // one is never run.
      if (!guarded(() => Array.isArray(raw))) {
        throw new TypeError(`${guarded(() => describeValue(raw))} is not a list`);
      }
      // The length is read ONCE, capped before one item is read, and never read again (a Proxy
      // that answers another length the second time changes nothing): the items are taken by that
      // length, each once, into a list of the engine's own.
      // Cast justified: Array.isArray(raw) was just checked, inside the same guard.
      const length = guarded(() => (raw as unknown[]).length);
      if (!Number.isSafeInteger(length) || length < 0) {
        throw new TypeError('the list has an invalid length');
      }
      if (length > MAX_LISTED_POINTERS) {
        throw new RangeError(`${length} pointers, more than the ${MAX_LISTED_POINTERS} allowed`);
      }
      const taken: unknown[] = [];
      for (let index = 0; index < length; index += 1) {
        try {
          // Cast justified: raw is an array (checked above); each item is read once, guarded.
          taken.push(guarded(() => (raw as unknown[])[index]));
        } catch (error) {
          handleThrown(error);
          throw new Error(
            `listVariables of ${source}/${index} could not be read: ${describeThrown(error)}`,
            { cause: error },
          );
        }
      }
      // What was taken crosses once, through the one reader: copied, bounded, its text weighed.
      // Cast justified: `taken` is a list of the engine's own, so the reader returns a list.
      const answer = readBounded(taken, crossing.limits, `listVariables of ${source}`, {
        leafLimit: 'maxInputLeaves',
        budget: crossing.budget,
        budgetMode: 'text',
      }) as unknown[];
      // A refused write taints the call even when the plugin caught it and answered: the rule's
      // reads are unknown (AG2).
      if (scope.wrote !== undefined) throw new Error(scope.wrote);
      items = [];
      for (let index = 0; index < answer.length; index += 1) items.push(answer[index]);
    } catch (error) {
      handleThrown(error);
      // A bound of the engine is not a plugin that failed: it is named, and it ends the evaluation.
      if (isRaisedLimit(error)) throw attributeLimit(error, origin);
      problem('failed', source, `failed: ${describeThrown(error)}`);
      return;
    }
    crossing.deadline?.();
    for (const item of items) {
      let segments: string[];
      try {
        if (typeof item !== 'string') throw new TypeError('not a string');
        segments = parsePointer(item);
      } catch (thrown) {
        handleThrown(thrown);
        const shown = typeof item === 'string' ? item : describeValue(item);
        problem('non-pointer', source, `returned a non-pointer: ${shown}`);
        continue;
      }
      const [variable, name] = segments;
      // Nothing reads "all outputs" or the whole context in wave 1: such a rule would be ordered
      // as reading no output. It is an invalid path, so the rule's reads are unknown (D-39).
      const whole =
        variable === undefined
          ? 'the whole context'
          : OUTPUT_VARIABLES.has(variable) && name === undefined
            ? `all of ${variable}`
            : undefined;
      if (whole !== undefined) {
        problem(
          'invalid-path',
          source,
          `returned an invalid path: ${item === '' ? "''" : String(item)} (${whole} is not a fact to read)`,
        );
        continue;
      }
      if (segments.includes('-')) {
        problem(
          'invalid-index',
          source,
          `returned an invalid path: ${String(item)} ('-' is not an index)`,
          String(item),
        );
        continue;
      }
      // Cast justified: the item is a string that passed the pointer checks above.
      pointers.add(item as JsonPointer);
      named?.add(item as JsonPointer);
      if (variable !== undefined && OUTPUT_VARIABLES.has(variable) && name !== undefined) {
        outputs.add(name);
      }
    }
  };

  if (rule.condition !== undefined && !modelOnly) {
    if (dsl?.listVariables === undefined) declared = false;
    else {
      const value = rule.condition.value;
      const scope = new ViewScope();
      collect(
        rule.condition.dsl,
        () => askListVariables(dsl, scope.trapped(value)),
        `dsl:${rule.condition.dsl}`,
        scope,
      );
    }
  }
  // An exception carrier reads nothing through its model: it declares nothing and lacks nothing.
  if (rule.model === EXCEPTION_MODEL) {
    // no model part
  } else if (model?.listVariables === undefined) declared = false;
  else {
    const params = rule.params;
    const scope = new ViewScope();
    collect(
      model.name,
      () => askListVariables(model, scope.trapped(params)),
      `model:${model.name}`,
      scope,
      modelPointers,
    );
  }

  return {
    pointers: [...pointers],
    modelPointers: [...modelPointers],
    outputs: [...outputs],
    declared,
    problems,
  };
}

// The faults of a marked `undetermined(...)` value, known by identity (never by class or text).
const MALFORMED = new WeakSet<object>();
const malformed = (message: string): Error => {
  const error = new Error(message);
  MALFORMED.add(error);
  return error;
};

/** True for the fault `readUndetermined` raised for a value that is not what it must be. */
export const isMalformedUndetermined = (error: unknown): error is Error =>
  typeof error === 'object' && error !== null && MALFORMED.has(error);

/**
 * Reads what a model said it lacks (R40): the `missing` and `reason` of a value for which
 * `isUndetermined` holds, and nothing else. Both are own data members; `missing` is a list of at
 * most `MAX_LISTED_POINTERS` pointers (refused before one item is read), each held to
 * `maxStringLength` and accepted by `parsePointer` without a `-` segment; `reason`, when present,
 * is a string. The whole read counts in the joint budget of the evaluation. A fault of the value
 * is a fault `isMalformedUndetermined` tells; a bound of the evaluation is the engine's own error.
 */
export function readUndetermined(
  marked: object,
  crossing: Crossing,
  what: string,
): { missing: JsonPointer[]; reason: string | undefined } {
  const own = (key: string): unknown => {
    const descriptor = guarded(() => Reflect.getOwnPropertyDescriptor(marked, key));
    if (descriptor === undefined) return undefined;
    if (!('value' in descriptor)) throw malformed(`${key} is not a data member`);
    return descriptor.value as unknown;
  };
  try {
    const list = own('missing');
    if (!guarded(() => Array.isArray(list))) throw malformed('missing is not a list');
    const length = guarded(() => (list as unknown[]).length);
    if (!Number.isSafeInteger(length) || length < 0 || length > MAX_LISTED_POINTERS) {
      throw malformed(`${length} pointers, more than the ${MAX_LISTED_POINTERS} allowed`);
    }
    const taken: unknown[] = [];
    for (let index = 0; index < length; index += 1) {
      taken.push(guarded(() => (list as unknown[])[index]));
    }
    const reasonGiven = own('reason');
    if (reasonGiven !== undefined && typeof reasonGiven !== 'string') {
      throw malformed('reason is not a string');
    }
    const answer = readBounded(taken, crossing.limits, what, {
      leafLimit: 'maxRuleLeaves',
      budget: crossing.budget,
      budgetMode: 'text',
    }) as unknown[];
    const missing: JsonPointer[] = [];
    for (const item of answer) {
      if (typeof item !== 'string') throw malformed('a pointer is not a string');
      let segments: string[];
      try {
        segments = parsePointer(item);
      } catch (thrown) {
        handleThrown(thrown);
        throw malformed('a pointer is not a JSON pointer');
      }
      if (segments.length === 0) throw malformed('a pointer names the whole document');
      if (segments.includes('-')) throw malformed("a pointer has a '-' segment");
      missing.push(item as JsonPointer);
    }
    const reason =
      reasonGiven === undefined
        ? undefined
        : (readBounded(reasonGiven, crossing.limits, what, {
            leafLimit: 'maxRuleLeaves',
            budget: crossing.budget,
            budgetMode: 'text',
          }) as string);
    return { missing, reason };
  } catch (error) {
    handleThrown(error);
    if (isMalformedUndetermined(error)) throw error;
    // A bound of one value is that rule's fault; the budget of the evaluation is the engine's.
    if (isRaisedLimit(error) && error.limit !== 'maxHookLeaves') {
      throw malformed(`past ${error.limit}`);
    }
    if (isRaisedLimit(error)) throw attributeLimit(error, what);
    throw malformed(describeThrown(error));
  }
}
