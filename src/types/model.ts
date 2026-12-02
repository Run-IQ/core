import type { UndeterminedResult } from '../engine/undetermined.js';
import type { JsonPointer, OutputDeclaration } from '@run-iq/spec';
import type { Rule } from './rule.js';
import type { OutputValue } from './output.js';

export interface ValidationResult {
  readonly valid: boolean;
  readonly errors?: readonly string[] | undefined;
}

/**
 * A computed value with an optional explanation, kept in the breakdown and the trace. The engine
 * reads a plain object with an own `value` as a `CalculationOutput`; for an `object` output, only
 * when `value` and `detail` are its only keys (return `{ value: { value: 1 } }` for the object
 * `{ value: 1 }`).
 */
export interface CalculationOutput<V extends OutputValue = number> {
  readonly value: V;
  readonly detail?: unknown;
}

export interface ParamDescriptor {
  readonly type: string;
  readonly description?: string | undefined;
}

/**
 * A calculation model. `V` is the type of the value it computes: `number` by default, so that
 * models written before typed outputs keep compiling unchanged.
 */
export interface CalculationModel<V extends OutputValue = number> {
  readonly name: string;
  readonly version: string;
  /**
   * The output the model feeds: its type and how contributions combine. Absent means
   * `DEFAULT_OUTPUT_DECLARATION` of `@run-iq/spec` (`number`, `sum`). The output's name is the
   * rule's `output` (`'value'` when absent).
   */
  readonly output?: OutputDeclaration | undefined;

  validateParams(params: unknown): ValidationResult;

  /**
   * Computes the rule's contribution. The arguments are views that refuse every write: `input` is
   * the evaluation's own data, `rule` and its `params` the engine's rule, which holds no `Date`
   * (dates are `YYYY-MM-DDTHH:MM:SS.sssZ` strings, civil dates `YYYY-MM-DD`). A write (assignment,
   * `delete`, `defineProperty`) throws a `FrozenViewWriteError`: the rule is pending `ERROR` with
   * cause `MODEL_ERROR` and detail `wrote to its input: <key>`. The same holds for
   * `validateParams`. Any other throw, a `TypeError` of the
   * model's own included, fails the whole evaluation. A returned `UndeterminedResult` makes the
   * rule pending `UNDETERMINED` and adds its missing pointers to `missingFacts`. What the model
   * returns is copied. A view cannot be passed to `structuredClone`: copy the part you need first.
   * `Object.freeze` and `Object.preventExtensions` on a view are not writes. An error counts as a
   * refused write only if a view of this very call threw it: a model that throws a
   * `FrozenViewWriteError` of its own, or one it caught in another call, fails the evaluation. A throw of the model's own (an error from a getter of its output included) fails the evaluation too, as an `UnexpectedEngineError` whose `cause` is the text of what it threw (`name`, `message`,
   * `code`, each cut). A refused write taints the call: when the model catches the error and
   * returns normally, the rule is still pending `ERROR` with `MODEL_ERROR`. The `output` declaration is copied when the model is registered.
   */
  calculate(
    input: Record<string, unknown>,
    matchedRule: Readonly<Rule>,
    params: unknown,
  ): V | CalculationOutput<V> | UndeterminedResult;

  describeParams?(): Record<string, ParamDescriptor>;

  /**
   * The JSON pointers, into the evaluation context, of the facts the model reads for these
   * `params` (`/revenue/total`; D-1), joined with those of the rule's condition by `readsOf`.
   * This function is called during `evaluate`, before the condition and model stages. After a
   * substitution it is called again with the final params. A model that returns anything else, or
   * throws, has its rule's reads treated as unknown (D-39); a model without it declares nothing.
   */
  listVariables?(params: unknown): JsonPointer[];
}
