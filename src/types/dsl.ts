import type { JsonPointer, JsonValue } from '@run-iq/spec';

export interface DSLOperatorDoc {
  readonly name: string;
  readonly description: string;
  readonly syntax: string;
}

export interface DSLExampleDoc {
  readonly description: string;
  readonly expression: unknown;
}

export interface DSLSyntaxDoc {
  readonly description: string;
  readonly conditionFormat: string;
  readonly operators: readonly DSLOperatorDoc[];
  readonly examples: readonly DSLExampleDoc[];
}

/** What a DSL can promise about the way it computes. */
export interface DSLCapabilities {
  /** Decimals are computed exactly (no binary floating point). */
  readonly exactDecimals: boolean;
  /**
   * The DSL decides through `evaluateTruth` and can answer `unknown` for a condition that reads an
   * absent fact. A DSL with `threeValued: true` must provide a function `evaluateTruth`: the
   * registration is refused otherwise.
   */
  readonly threeValued?: boolean | undefined;
  /** The DSL's own bounds: identifier names (`maxNodes`) with positive safe integers; core does not know the names. */
  readonly limits?: Readonly<Record<string, unknown>> | undefined;
}

/** The truth of a condition in three values: `'unknown'` when a fact it reads is absent. */
export type TruthValue = boolean | 'unknown';

/** What `evaluateTruth` returns. `boundedReads` names the reads the answer was bounded by. */
export interface TruthResult {
  readonly value: TruthValue;
  readonly boundedReads?: readonly JsonPointer[];
}

export interface DSLEvaluator {
  readonly dsl: string;
  readonly version: string;

  /**
   * Decides whether the condition holds: it must return exactly `true` or `false`, nothing else
   * is converted. Synchronous: a promise it returns is a breach (the rule is pending `ERROR`,
   * `DSL_ERROR`), never awaited. The engine times the call with `performance.now()`: an answer
   * that came back after more than `timeout.dsl` is discarded and the rule is pending `ERROR`,
   * `TIMEOUT`. `expression` and `context` are write-trapping views of the engine's own data, never
   * the caller's objects; every date in them is a string, never a `Date`. A refused write taints
   * the call: even when the DSL catches the error and answers, the rule is pending `ERROR`,
   * `DSL_ERROR`. What it returns is read once, bounded, and weighed.
   */
  evaluate(expression: unknown, context: Record<string, unknown>): boolean;

  /**
   * The three-valued form of `evaluate`, for a DSL registered with `capabilities.threeValued:
   * true` (registration requires this function, and the engine always calls it for that DSL).
   * Synchronous, like `evaluate`: a thenable is a breach and a call past `timeout.dsl` is a
   * pending `TIMEOUT`. It answers `{ value: true | false | 'unknown' }`; the engine reads
   * `value` strictly, never by truthiness. A malformed answer or a refused write is a pending
   * `DSL_ERROR`.
   */
  evaluateTruth?(expression: unknown, context: Record<string, unknown>): TruthResult;

  /**
   * The JSON pointers, into the evaluation context, of the facts the expression reads
   * (`/revenue/total`, `/$outputs/risk`, `/$dates/effective`, `/$dimensions/country`; D-1). The
   * engine reports in `EvaluationResult.missingFacts` the sorted, unique union of absent declared
   * condition reads and the `missing` pointers of pending `UNDETERMINED` model results. Facts of
   * `data`, `/$dates/...` and `/$dimensions/...` can be absent; unavailable engine variables and
   * invalid pointers are not reported. A DSL that returns anything else (a dotted path, a throw)
   * has its rule's reads treated as unknown (`readsOf`, D-39); a DSL without it declares nothing.
   */
  listVariables?(expression: unknown): JsonPointer[];

  /**
   * Computes a value from an expression and the evaluation context (shape only in 9L: nothing
   * calls it yet).
   */
  compute?(expression: unknown, context: Record<string, unknown>): JsonValue;

  /** What the DSL promises (shape only in 9L). */
  readonly capabilities?: DSLCapabilities | undefined;

  describeSyntax?(): DSLSyntaxDoc;
}
