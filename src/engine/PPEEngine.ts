import { charsOfResultOutcomes } from './ruleOutcome.js';
import type { PendingRule } from './ruleOutcome.js';
import { EXCEPTION_MODEL, canonicalize } from '@run-iq/spec';
import type { JsonValue } from '@run-iq/spec';
import type { Rule } from '../types/rule.js';
import type { EvaluationInput } from '../types/input.js';
import type { SkippedRule, UnsealedResult } from '../types/result.js';
import type {
  BeforeEvaluateResult,
  DslRegistryApi,
  ModelRegistryApi,
  PPEPlugin,
  PluginContext,
} from '../types/plugin.js';
import type { DSLEvaluator } from '../types/dsl.js';
import type { ISnapshotAdapter } from '../types/snapshot.js';
import type { Diagnostic } from '../types/diagnostic.js';
import { ValidationError } from '../errors/ValidationError.js';
import { clip } from '../utils/frozenCopy.js';
import { DuplicateRequestError } from '../errors/DuplicateRequestError.js';
import { PipelineTimeoutError } from '../errors/PipelineTimeoutError.js';
import { UnexpectedEngineError } from '../errors/UnexpectedEngineError.js';
import { PluginHookError } from '../errors/PluginHookError.js';
import type { PPEError } from '../errors/PPEError.js';
import { attachOnErrorFailure } from '../errors/PPEError.js';
import { ModelRegistry, snapshotModels } from '../registry/ModelRegistry.js';
import { PluginRegistry } from '../registry/PluginRegistry.js';
import { DSLRegistry, snapshotDsls } from '../registry/DSLRegistry.js';
import { InputSanitizer } from '../security/InputSanitizer.js';
import type { PreparedInput } from '../security/InputSanitizer.js';
import { isRaisedLimit, raiseLimit } from '../errors/EngineLimitError.js';
import { checkDerivedSeed } from '../input/inputSeed.js';
import type { InputSeedConfig } from '../input/inputSeed.js';
import { readEngineConfig } from './engineConfig.js';
import { copyCallerData, copyCallerValue } from './callerCopy.js';
import { markerKind } from '../utils/plain.js';
import { handleThrown, isDate } from '../utils/reflect.js';
import type { Refuse } from './callerCopy.js';
import { isEngineErrorNamed } from '../errors/engineError.js';
import { EngineConfigError } from '../errors/EngineConfigError.js';
import type { EngineLimits, EngineLimitsInput } from '../limits.js';
import { EVALUATE_OPTION_NAMES } from '../types/options.js';
import type { EvaluateOptions } from '../types/options.js';
import { RuleFilter } from './RuleFilter.js';
import { RuleValidator } from '../security/RuleValidator.js';
import { ExceptionProcessor } from './ExceptionProcessor.js';
import { ExecutionPipeline } from './ExecutionPipeline.js';
import { DominanceResolver } from './DominanceResolver.js';
import { guardDominants, releaseDominated } from './dominanceGuard.js';
import { outputOf } from './outputDeclaration.js';
import { compareByPriorityThenIdentity, compareRuleIdentity } from './resolveTie.js';
import { comparePointers } from '@run-iq/spec';
import { TraceBuilder } from './TraceBuilder.js';
import { PluginSandbox } from '../security/PluginSandbox.js';
import { SnapshotManager } from '../snapshot/SnapshotManager.js';
import { SnapshotSerializer } from '../snapshot/SnapshotSerializer.js';
import { VERSION } from '../utils/version.js';
import { frozenErrorCopy } from '../utils/frozenCopy.js';
import { describeThrown, groupOf, ruleLabel } from '../utils/values.js';
import { acceptAfterEvaluate } from './afterEvaluateTransition.js';
import { readBeforeEvaluate } from './beforeEvaluateResult.js';
import { Budget, RuleLedger, charsOfRule, readItems } from './pluginBoundary.js';
import { callAsync, callSync, describeFault, faultOf, reading } from './pluginPort.js';
import { isolate } from './trust.js';
import type { PluginHandle } from '../registry/PluginRegistry.js';
import type { Crossing } from './pluginBoundary.js';
import { ViewScope } from './frozenView.js';
import type { LedgerOutcome } from './pluginBoundary.js';
import type { BeforeEvaluateReading } from './beforeEvaluateResult.js';

export interface PPEEngineConfig {
  readonly plugins: PPEPlugin[];
  readonly dsls: DSLEvaluator[];
  readonly snapshot?: ISnapshotAdapter | undefined;
  /**
   * Defaults to `true`. Both strict and lenient evaluations require `meta.effectiveDate` or
   * `meta.dates.effective`; without one, lenient mode refuses with `NOT_YET_SUPPORTED` until 9P
   * defines its clock. Strict mode additionally refuses rule conflicts and snapshot failures.
   */
  readonly strict?: boolean | undefined;
  /**
   * `dsl`: each synchronous DSL call is measured; an answer past it is a pending `TIMEOUT`.
   * `hook`: each awaited hook. `pipeline`: the whole evaluation, by a timer for what is awaited and
   * by the clock after each plugin call returns (a synchronous call cannot be interrupted): past it
   * the evaluation rejects `PipelineTimeoutError`, nothing is saved. `calculate` has no timeout of
   * its own.
   */
  readonly timeout?:
    | {
        readonly dsl?: number | undefined;
        readonly hook?: number | undefined;
        readonly pipeline?: number | undefined;
      }
    | undefined;
  readonly onConflict?: 'throw' | 'first' | undefined;
  /** Defaults to `throw`: integrity failures reject `evaluate` with `ValidationError`. `skip` makes
   * checksum and malformed-rule failures pending `ERROR`; faults found after integrity stay pending
   * in both modes. */
  readonly onChecksumMismatch?: 'throw' | 'skip' | undefined;
  readonly dryRun?: boolean | undefined;
  readonly onSnapshotError?: ((error: unknown) => void) | undefined;
  /**
   * The bounds of an evaluation, over `DEFAULT_LIMITS`. Refused at construction (`ValidationError`)
   * when a value is not a positive integer, a key is unknown, or `maxInputDepth` is above 1000.
   */
  readonly limits?: EngineLimitsInput | undefined;
  /**
   * Where the salt of the input digest comes from (Task 10 uses it): `{ secret }` of at least 32
   * bytes, or `{ derive(requestId) }` returning exactly 32. Checked in 9L: the secret at
   * construction, `derive` at each evaluation.
   */
  readonly inputSeed?: InputSeedConfig | undefined;
}

const ENGINE_VERSION = VERSION;

/**
 * Checks the names of the options of `evaluate`: an object (or none), whose members are among
 * `EVALUATE_OPTION_NAMES`, whatever the value (a misspelled name with an unset value is still a
 * misspelling). Their values are checked by
 * the tasks that wire them. Throws `ValidationError` (`Invalid evaluate options`).
 */
function checkEvaluateOptions(options: unknown): void {
  if (options === undefined) return;
  // The options cross through the one inbound copier: own data properties only, a plain object.
  const copy = copyCallerValue(options, '/options', { kind: 'record' }, (path, reason) => {
    const text =
      path === '/options' && reason === 'must be an object'
        ? 'evaluate options must be an object'
        : `evaluate options ${path}: ${reason}`;
    return new ValidationError('Invalid evaluate options', [text]);
  });
  // Every unknown name is told, in the order given, whatever its value.
  const unknown = Object.keys(copy).filter(
    (name) => !(EVALUATE_OPTION_NAMES as readonly string[]).includes(name),
  );
  if (unknown.length > 0) {
    throw new ValidationError(
      'Invalid evaluate options',
      unknown.map((name) => `unknown evaluate option: ${name}`),
    );
  }
}

/** The engines built by the constructor: a method called on anything else is refused (AJ4). */
const ENGINES = new WeakSet<object>();

function assertEngine(self: unknown, method: string): void {
  if (typeof self !== 'object' || self === null || !ENGINES.has(self)) {
    throw new ValidationError(`${method} called on something that is not a PPEEngine`, [
      `${method} must be called on an engine`,
    ]);
  }
}

export class PPEEngine {
  readonly #modelRegistry: ModelRegistry;
  readonly #pluginRegistry: PluginRegistry;
  readonly #dslRegistry: DSLRegistry;
  readonly #dominanceResolver: DominanceResolver;
  readonly #sandbox: PluginSandbox;
  readonly #snapshotManager: SnapshotManager;
  readonly #plugins: readonly PluginHandle[];
  readonly #strict: boolean;
  readonly #conflictMode: 'throw' | 'first';
  readonly #dryRun: boolean;
  readonly #pipelineTimeout: number | undefined;
  readonly #limits: EngineLimits;
  readonly #inputSeed: InputSeedConfig | undefined;
  readonly #onChecksumMismatch: 'throw' | 'skip';

  constructor(given: PPEEngineConfig) {
    // Whatever goes wrong while building, the caller receives an engine error: one the engine
    // created is itself, anything else is wrapped (text only), by identity (AI1).
    try {
      // The options are read once and checked: an unknown key or a value of the wrong type is an
      // `EngineConfigError` with its path, never coerced (AH6).
      const config = readEngineConfig(given);
      this.#strict = config.strict ?? true;
      this.#conflictMode = config.onConflict ?? (this.#strict ? 'throw' : 'first');
      this.#dryRun = config.dryRun ?? false;
      this.#pipelineTimeout = config.timeout.pipeline;
      this.#limits = config.limits;
      this.#inputSeed = config.inputSeed;

      this.#modelRegistry = new ModelRegistry();
      this.#pluginRegistry = new PluginRegistry();
      this.#dslRegistry = new DSLRegistry();
      this.#dominanceResolver = new DominanceResolver();

      this.#sandbox = new PluginSandbox(config.timeout.hook ?? 500, config.timeout.dsl ?? 100);

      this.#onChecksumMismatch = config.onChecksumMismatch ?? 'throw';

      this.#snapshotManager = new SnapshotManager(
        this.#dryRun ? null : (config.snapshot ?? null),
        this.#strict,
        config.onSnapshotError,
      );

      // Register DSL evaluators
      config.dsls.forEach((dsl, slot) => {
        try {
          this.#dslRegistry.register(dsl as DSLEvaluator);
        } catch (error) {
          handleThrown(error);
          // A DSL that cannot be registered (a duplicate name, a member that is not a function) is a
          // configuration fault, named by where it stands.
          throw new EngineConfigError(`/dsls/${slot}`, describeFault(faultOf(error)));
        }
      });

      // Initialize plugins. Each is read once, when it is registered; from then on the engine uses
      // what it took (a name and a version it checked, the functions) and calls them through the port.
      // What a plugin is handed are two thin views of the registries, closures over the real ones:
      // they register, look up and list, and reach nothing else of the engine.
      const models = this.#modelRegistry;
      const dsls = this.#dslRegistry;
      const modelApi: ModelRegistryApi = {
        register: (model) => models.register(model),
        get: (name) => models.describe(name),
        has: (name) => models.has(name),
        getAll: () => models.describeAll(),
      };
      const dslApi: DslRegistryApi = {
        register: (evaluator) => dsls.register(evaluator),
        get: (dsl) => dsls.describe(dsl),
        has: (dsl) => dsls.has(dsl),
        getAll: () => dsls.describeAll(),
      };
      Object.freeze(modelApi);
      Object.freeze(dslApi);
      const context: PluginContext = Object.freeze({
        modelRegistry: modelApi,
        dslRegistry: dslApi,
        engineVersion: ENGINE_VERSION,
      });

      const handles: PluginHandle[] = [];
      {
        // A constructor called from inside a plugin's callback raises for no read in progress.
        const restore = isolate();
        try {
          for (const [slot, plugin] of config.plugins.entries()) {
            let handle: PluginHandle;
            try {
              handle = this.#pluginRegistry.register(plugin as PPEPlugin);
            } catch (error) {
              handleThrown(error);
              throw new EngineConfigError(`/plugins/${slot}`, describeFault(faultOf(error)));
            }
            handles.push(handle);
            try {
              // `onInit` is synchronous: a promise it returns is a fault, and its rejection is handled.
              callSync(handle.onInit, plugin as PPEPlugin, [context]);
            } catch (error) {
              handleThrown(error);
              // A throw of plugin code reaches the caller as the engine's own error, holding its text.
              throw new PluginHookError(handle.name, 'onInit', error);
            }
          }
        } finally {
          restore();
        }
      }
      this.#plugins = handles;
      ENGINES.add(this);
    } catch (error) {
      handleThrown(error);
      throw UnexpectedEngineError.wrap(error);
    }
  }

  /**
   * Evaluates `rules` against `input`.
   *
   * `result.diagnostics` lists, in this order: the engine's own diagnostics (rule filter), then
   * the `beforeEvaluate` diagnostics by plugin in registration order, then the `afterEvaluate`
   * ones by plugin in registration order (see `PPEPlugin` for what each hook reports).
   *
   * With `timeout.pipeline`, rejects with `PipelineTimeoutError` past that delay; its timer is
   * cleared whatever the outcome. The pipeline still running then is aborted: it stops at its
   * next step, before any further hook, before saving, and without calling `onError`.
   */
  async evaluate(
    rules: ReadonlyArray<Rule>,
    input: EvaluationInput,
    options?: EvaluateOptions,
  ): Promise<UnsealedResult> {
    assertEngine(this, 'PPEEngine.evaluate');
    const abort = new AbortController();
    const timeoutMs = this.#pipelineTimeout;
    // The deadline is also read after each plugin call returns (R43): a synchronous call cannot be
    // interrupted, and a timer cannot fire while it runs. The clock is the global one, at call time.
    const startedAt = performance.now();
    const deadline = (): void => {
      if (timeoutMs !== undefined && performance.now() - startedAt > timeoutMs) {
        throw new PipelineTimeoutError(timeoutMs);
      }
    };
    if (timeoutMs === undefined)
      return this.#executeEvaluation(rules, input, options, abort.signal, deadline);

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = new PipelineTimeoutError(timeoutMs);
        abort.abort(error);
        reject(error);
      }, timeoutMs);
    });
    try {
      return await Promise.race([
        this.#executeEvaluation(rules, input, options, abort.signal, deadline),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Runs the pipeline; an error it throws goes to every plugin's `onError`, then to the caller,
   * unless the evaluation was aborted (its caller already has a `PipelineTimeoutError`).
   */
  async #executeEvaluation(
    rules: ReadonlyArray<Rule>,
    input: EvaluationInput,
    options: EvaluateOptions | undefined,
    signal: AbortSignal,
    deadline: () => void,
  ): Promise<UnsealedResult> {
    const seen: { input?: EvaluationInput } = {};
    try {
      // An evaluation started from inside a plugin's callback (a nested engine) raises its errors
      // for no read of the evaluation around it.
      const restore = isolate();
      let running: Promise<UnsealedResult>;
      try {
        running = this.#runPipeline(rules, input, options, signal, seen, deadline);
      } finally {
        restore();
      }
      return await running;
    } catch (error) {
      handleThrown(error);
      if (signal.aborted) throw error;
      // What the plugins are told is not writable: one plugin cannot rewrite the attribution (the
      // `plugin`, the `message`) of a failure that the caller then receives. Nor is the input: it
      // is the engine's frozen copy, never the caller's object.
      // What the caller receives is always an engine error: one the engine raised is itself, and
      // anything else (a bug of the engine, a callback of the caller) is wrapped, holding its text
      // only. `onErrorFailures` is thus always readable on it.
      const received = UnexpectedEngineError.wrap(error);
      const told = frozenErrorCopy(received) as PPEError;
      const shown = seen.input === undefined ? ABSENT_INPUT : hookView(seen.input);
      for (const plugin of this.#plugins) {
        if (!plugin.onError) continue;
        try {
          // `onError` is synchronous: a promise it returns is a fault, and its rejection handled.
          callSync(plugin.onError, plugin.source, [told, shown]);
        } catch (thrown) {
          handleThrown(thrown);
          // A failing `onError` is never dropped, and never replaces the original error: the
          // caller receives that one, unchanged, with every failure of an `onError` attached to its
          // `onErrorFailures` list, in plugin order, each a `PluginHookError` with `hook: 'onError'`
          // held as bounded text (B59, B60).
          attachOnErrorFailure(received, new PluginHookError(plugin.name, 'onError', thrown));
        }
      }
      throw received;
    }
  }

  /**
   * The engine's own copies of the source rules: the list read once (its length once, each item
   * once), each rule bounded on its own (`maxInputLeaves`, `maxInputDepth`), frozen, with its own
   * `Date`s. A rule that cannot be read is a `ValidationError`; the caller's objects are never
   * frozen, read again, or handed to a plugin.
   */
  #copySourceRules(items: readonly unknown[], owned: WeakSet<object>): Rule[] {
    try {
      // Each rule crosses the one inbound copier (AL8), held to its bounds: the reader below only
      // ever sees the engine's own copies, never the caller's objects.
      const given = copyCallerRuleItems(items, this.#limits);
      // justification: each item is a copy of a rule; the validator checks it as one.
      const copies = readItems(
        given,
        this.#limits,
        'rules',
        new Budget('maxRuleSetNodes', this.#limits.maxRuleSetNodes),
        owned,
      ) as Rule[];
      // Two given rules with one `id@version` are refused, identical copies included: the engine
      // never guesses which of them is meant (B24).
      const slots = new Map<string, number>();
      copies.forEach((rule, slot) => {
        const { id, version } = rule as { id?: unknown; version?: unknown };
        if (typeof id !== 'string' || typeof version !== 'number') return;
        const label = `${id}@${version}`;
        const first = slots.get(label);
        if (first !== undefined) {
          throw new ValidationError('Invalid rules', [
            `rules/${first} and rules/${slot} are both ${clip(label)}`,
          ]);
        }
        slots.set(label, slot);
      });
      return copies;
    } catch (error) {
      handleThrown(error);
      if (isEngineErrorNamed(error, 'ValidationError')) throw error;
      if (isRaisedLimit(error)) throw error;
      throw new ValidationError('Invalid rules', [describeThrown(error)]);
    }
  }

  /**
   * Refuses, by name, an evaluation whose record cannot fit: the text of its rules (once) and of its
   * input (once, and again in each step of the trace) is a lower bound of the record, known before
   * anything is cloned or serialized.
   */
  #assertRecordRoom(
    rules: ReadonlyArray<Rule>,
    inputChars: number,
    steps: number,
    pluginChars: number,
    /** The engine's own text of the outcomes (R47): the `proofDetail` of every skip and pending rule. */
    outcomeChars = 0,
  ): void {
    let chars = inputChars * (1 + steps) + pluginChars + outcomeChars;
    for (const rule of rules) chars += charsOfRule(rule);
    if (chars > this.#limits.maxRecordLength) {
      throw raiseLimit('maxRecordLength', this.#limits.maxRecordLength, chars);
    }
  }

  /**
   * Checks an input and makes its plain copy (`InputSanitizer.prepare`), then holds it to strict
   * mode: the evaluation date, as `meta.effectiveDate` or `meta.dates.effective`, must be given.
   * Lenient mode also refuses a missing date until 9P defines its clock. The caller's input and
   * each input a `beforeEvaluate` hook returns go through here.
   */
  #acceptInput(input: unknown): PreparedInput {
    const prepared = InputSanitizer.prepare(input, this.#limits);
    if (prepared.evaluationDate === undefined) {
      if (this.#strict) {
        throw new ValidationError('effectiveDate is required in strict mode', [
          'meta.effectiveDate or meta.dates.effective must be provided when strict mode is enabled',
        ]);
      }
      throw new ValidationError('NOT_YET_SUPPORTED', [
        'an evaluation date is required until 9P defines the lenient-mode clock',
      ]);
    }
    return prepared;
  }

  async #runPipeline(
    rules: ReadonlyArray<Rule>,
    input: EvaluationInput,
    options: EvaluateOptions | undefined,
    signal: AbortSignal,
    seen: { input?: EvaluationInput },
    deadline: () => void,
  ): Promise<UnsealedResult> {
    // The options and the number of rules come first: no hook runs, nothing is read, for a call
    // that is refused whatever the input.
    checkEvaluateOptions(options);
    // The rules and the input cross the one inbound copier (AL8) before anything reads them: the
    // list of rules first (its length against `maxRules`, nothing of a rule read), then the input,
    // then each rule, below. What the engine works on from here is its own copy.
    const givenRules = copyCallerValue(
      rules,
      'rules',
      {
        kind: 'list',
        max: this.#limits.maxRules,
        tooMany: (length) => raiseLimit('maxRules', this.#limits.maxRules, length),
      },
      refuseRules,
    );
    const givenInput = copyCallerInput(input, this.#limits);

    const traceBuilder = new TraceBuilder();
    const allSkipped: SkippedRule[] = [];
    const allPending: PendingRule[] = [];

    // Step 1: Input validation. One plain copy of the input is made and checked; the hooks, the
    // rules and the models all work on it, never on the caller's object (D-5).
    const prepared = this.#acceptInput(givenInput);
    // The request id read once, by `prepare`: the seed, the duplicate check, the result and the
    // record all use this one, never the caller's object again.
    seen.input = prepared.input;
    const requestId = prepared.input.requestId;
    const tenantId = prepared.input.meta.tenantId;
    checkDerivedSeed(this.#inputSeed, requestId);

    // Step 2: Idempotence check
    const alreadyExists = await this.#snapshotManager.exists(requestId);
    if (alreadyExists) throw new DuplicateRequestError(requestId);

    // The registries are fixed for this evaluation: a model or a DSL registered or replaced while
    // it runs is not seen, so that what the rules are validated against is what runs.
    const models = snapshotModels(this.#modelRegistry);
    const dsls = snapshotDsls(this.#dslRegistry);
    // Everything plugin code hands the engine in this evaluation (what the hooks return, what the
    // models and the DSLs answer, the text of their errors) is read through the one reader and
    // counted against this one budget: three hooks cannot read three times as much.
    const budget = new Budget('maxHookLeaves', this.#limits.maxHookLeaves);
    const crossing: Crossing = { limits: this.#limits, budget, deadline };
    const ruleValidator = new RuleValidator(models, this.#onChecksumMismatch, crossing);
    const ruleFilter = new RuleFilter(dsls, this.#sandbox, crossing, models);
    const exceptionProcessor = new ExceptionProcessor(models, crossing);
    const executionPipeline = new ExecutionPipeline(
      models,
      this.#conflictMode,
      this.#limits,
      budget,
      deadline,
    );

    // Step 3: Rule validation (checksum of the source rules). The engine works on its own frozen
    // copies of the rules: the caller's objects are never handed to a hook, so a hook cannot
    // rewrite a rule in place, and a caller cannot change one while hooks are awaited.
    // The rules this evaluation owns: a set per evaluation, never shared with another evaluation
    // or another engine (an object from elsewhere is untrusted data, copied and counted).
    const owned: WeakSet<object> = new WeakSet();
    const sourceCopies = this.#copySourceRules(givenRules, owned);
    // The text of the rules alone may already be more than the record can hold: refused before any
    // checksum is computed.
    this.#assertRecordRoom(sourceCopies, prepared.chars, 0, 0);
    const initialValidation = ruleValidator.validate(sourceCopies);
    allPending.push(...initialValidation.pending);

    // The ledger of the given rules: held by the engine alone, from here on. Hooks get views of
    // it and what they return is checked against it; a label refused here cannot come back.
    const ledger = new RuleLedger(initialValidation.valid, sourceCopies.map(ruleLabel), owned);
    let currentRules: ReadonlyArray<Rule> = ledger.current();

    // Step 4: Plugin beforeEvaluate hooks. Their diagnostics follow the engine's own ones.
    const hookDiagnostics: Diagnostic[] = [];
    const pluginState: Record<string, JsonValue> = {};
    let currentInput = prepared.input;
    let currentInputNodes = prepared.leaves;
    let currentInputChars = prepared.chars;
    let currentMeta = prepared.meta;
    let currentDate = prepared.evaluationDate;
    for (const plugin of this.#plugins) {
      const hook = plugin.beforeEvaluate;
      if (!hook) continue;
      signal.throwIfAborted();
      let read: BeforeEvaluateReading;
      let accepted: PreparedInput;
      let outcome: LedgerOutcome;
      try {
        // The call is the port's; a throw, a rejection or a promise where none is allowed is a fault
        // of the plugin, held as text. What it returned is read once and checked as a whole:
        // nothing is committed unless every check passes.
        const returned = (
          await this.#sandbox.runHook(
            () => callAsync(hook, plugin.source, [hookView(currentInput), ledger.view()]),
            plugin.name,
            'beforeEvaluate',
            signal,
          )
        ).value as BeforeEvaluateResult;
        read = readBeforeEvaluate(plugin.name, returned, this.#limits, budget, owned);
        // The input a hook returns is checked as the caller's was (bounds, spec, strict mode),
        // and it is the same request: the idempotence check and the record rest on these two.
        const handed = read.input;
        accepted = reading(() => this.#acceptInput(handed));
        budget.add(accepted.leaves);
        if (accepted.input.requestId !== requestId) {
          throw new Error(
            `plugin ${plugin.name} changed requestId from ${JSON.stringify(requestId)} to ${JSON.stringify(accepted.input.requestId)}`,
          );
        }
        if (accepted.input.meta.tenantId !== tenantId) {
          throw new Error(
            `plugin ${plugin.name} changed meta.tenantId from ${JSON.stringify(tenantId)} to ${JSON.stringify(accepted.input.meta.tenantId)}`,
          );
        }
        // The rules and the skips are the given ones, or verified new ones: nothing rewritten,
        // doubled, dropped or invented.
        // The meta is the caller's declaration (the date, the named dates, the dimensions, the
        // tags): a hook may change the data, not what the caller declared.
        // The exact shape: which keys are present, and their values (an absent `tags` and an empty
        // one are different declarations), then the canonical form that the rules read.
        if (
          !sameCanonical(currentInput.meta, accepted.input.meta) ||
          !sameCanonical(currentMeta, accepted.meta)
        ) {
          throw new Error(`plugin ${plugin.name} changed meta, which only the caller declares`);
        }
        outcome = ledger.apply(plugin.name, read, ruleValidator);
      } catch (error) {
        handleThrown(error);
        // Fail closed: a decision computed without what a plugin was to prepare is not returned.
        signal.throwIfAborted();
        throw new PluginHookError(plugin.name, 'beforeEvaluate', error);
      }
      signal.throwIfAborted();
      deadline();
      currentInput = accepted.input;
      currentInputNodes = accepted.leaves;
      currentInputChars = accepted.chars;
      currentMeta = accepted.meta;
      currentDate = accepted.evaluationDate;
      currentRules = outcome.rules;
      allSkipped.push(...outcome.skipped);
      if (read.state !== undefined) pluginState[plugin.name] = read.state;
      if (outcome.added.length > 0) {
        hookDiagnostics.push(
          hookDiagnostic(
            plugin,
            'beforeEvaluate',
            `plugin ${plugin.name} added rules: ${outcome.added.join(', ')}`,
          ),
        );
      }
    }

    // Step 5: Rule filtering (on potentially mutated rules)
    signal.throwIfAborted();
    // #acceptInput has already refused a missing caller date before any hook ran. This second
    // check is only for the impossible case where a hook returns an input without the caller's
    // declared date; the hook's own input check raises the same named refusal.
    if (currentDate === undefined) {
      throw new ValidationError('NOT_YET_SUPPORTED', [
        'an evaluation date is required until 9P defines the lenient-mode clock',
      ]);
    }
    const now = currentDate;
    const filterResult = await ruleFilter.filter(currentRules, currentInput, now, currentMeta);
    allSkipped.push(...filterResult.skipped);
    allPending.push(...filterResult.pending);

    // Step 6: Native exceptions. The short-circuited values feed the output combination; the
    // exception records are for the proof (Task 10).
    const exceptionResult = exceptionProcessor.apply(
      filterResult.passed,
      this.#conflictMode,
      initialValidation.paramsFaults,
      allPending,
    );
    allSkipped.push(...exceptionResult.skipped);
    replacePending(
      allPending,
      exceptionResult.pending,
      exceptionResult.skipped.map((entry) => entry.rule),
    );

    // Step 7: Dominance resolution. A dominator that later ends pending cannot exclude its group.
    const dominants = guardDominants(exceptionResult.rules, allPending);
    allPending.push(...dominants.pending);
    const pendingDominated: SkippedRule[] = [];
    const pendingShortCircuited: Rule[] = [];
    const settledPending = allPending.filter((entry) => {
      const group = groupOf(entry.rule);
      const dominant =
        group === undefined
          ? undefined
          : dominants.rules.find(
              (rule) =>
                groupOf(rule) === group &&
                rule !== entry.rule &&
                rule.priority >= entry.rule.priority,
            );
      if (dominant === undefined) return true;
      if (
        entry.rule.model !== EXCEPTION_MODEL &&
        exceptionResult.shortCircuits.has(outputOf(entry.rule))
      ) {
        pendingShortCircuited.push(entry.rule);
        return false;
      }
      const detail = `dominated by ${ruleLabel(dominant)} in group ${group}`;
      pendingDominated.push({
        rule: entry.rule,
        reason: 'DOMINATED',
        detail,
        proofDetail: detail,
      });
      return false;
    });
    allPending.length = 0;
    allPending.push(...settledPending);
    const dominance = this.#dominanceResolver.resolve(dominants.rules, this.#conflictMode);
    const shortCircuitDominance = dominance.skipped.filter(
      (entry) =>
        entry.rule.model !== EXCEPTION_MODEL &&
        (entry.reason === 'DOMINATED' || entry.reason === 'RULE_CONFLICT') &&
        exceptionResult.shortCircuits.has(outputOf(entry.rule)),
    );
    const resolvedRules = [
      ...dominance.kept,
      ...shortCircuitDominance.map((entry) => entry.rule),
      ...pendingShortCircuited,
    ];
    allSkipped.push(
      ...pendingDominated,
      ...dominance.skipped.filter((entry) => !shortCircuitDominance.includes(entry)),
    );

    // Step 8: Execution and combination, output by output.
    const pipelineResult = executionPipeline.execute(
      resolvedRules,
      currentInput,
      traceBuilder,
      exceptionResult.shortCircuits,
      currentInputNodes,
      allPending,
      exceptionResult.pendingOutputs,
      filterResult.modelReads,
      exceptionResult.substituted,
    );
    replacePending(allPending, pipelineResult.pending);
    const late = releaseDominated(
      [...allSkipped, ...pipelineResult.skipped],
      pipelineResult.pending.filter((entry) => entry.reason !== 'PENDING_CARRIER'),
    );
    allSkipped.length = 0;
    allSkipped.push(...late.skipped);
    allPending.push(...late.pending);
    const pendingRules = new Set(allPending.map((entry) => entry.rule));
    const settledSkipped = allSkipped.filter((entry) => !pendingRules.has(entry.rule));
    allSkipped.splice(0, allSkipped.length, ...settledSkipped);
    const finalOutputs =
      late.pending.length === 0
        ? pipelineResult.outputs
        : (executionPipeline.markLate(
            pipelineResult.outputs,
            late.pending,
          ) as typeof pipelineResult.outputs);
    // Every stage lists its own exclusions; the decision lists them by id@version, whatever the
    // order of the rules (the sort is stable: a rule's stages keep their order).
    const skippedRules = [...allSkipped].sort((a, b) => compareRuleIdentity(a.rule, b.rule));

    // Build trace
    const trace = traceBuilder.build();

    // Build plugin/dsl versions
    const pluginVersions: Record<string, string> = {};
    for (const plugin of this.#plugins) {
      pluginVersions[plugin.name] = plugin.version;
    }

    const dslVersions = dsls.versions();

    // Build initial result
    let result: UnsealedResult = {
      requestId,
      value: finalOutputs.value.value,
      outputs: finalOutputs,
      breakdown: pipelineResult.breakdown,
      // A fired exception carrier is applied: it has no breakdown item and no trace step (R5).
      appliedRules: [...pipelineResult.applied, ...exceptionResult.firedCarriers].sort(
        compareByPriorityThenIdentity,
      ),
      skippedRules,
      // The lists are always present and frozen, so that `afterEvaluate` cannot add to them.
      pendingRules: Object.freeze(
        [...allPending].sort((a, b) => compareRuleIdentity(a.rule, b.rule)),
      ),
      // In `compareRuleIdentity` order of the rules, not the order of the label text (R4).
      readsUndeclared: Object.freeze(
        // A label once (a Set keeps the first place: linear, the rule set may be 100 000 rules).
        // The reads of a substituted rule are the ones asked again with its final params.
        [
          ...new Set(
            [
              ...filterResult.readsUndeclared.filter(
                (rule) =>
                  !pipelineResult.rereads.some(
                    (again) => ruleLabel(again.rule) === ruleLabel(rule),
                  ),
              ),
              ...pipelineResult.rereads
                .filter((again) => !again.declared)
                .map((again) => again.rule),
            ]
              .sort((a, b) => compareRuleIdentity(a, b))
              .map((rule) => ruleLabel(rule)),
          ),
        ],
      ),
      trace,
      diagnostics: [
        ...filterResult.diagnostics,
        ...exceptionResult.diagnostics,
        ...hookDiagnostics,
      ],
      // The absent reads of the conditions, and the pointers every pending `UNDETERMINED` rule
      // names (a model's own, R40 and R41): sorted, unique (R46).
      missingFacts: Object.freeze(
        [
          ...new Set([
            ...filterResult.missingFacts,
            ...allPending.flatMap((pending) =>
              pending.reason === 'UNDETERMINED' ? pending.missing : [],
            ),
          ]),
        ].sort(comparePointers),
      ),
      pluginState,
      engineVersion: ENGINE_VERSION,
      pluginVersions,
      dslVersions,
      timestamp: new Date(),
    };

    // Step 9: Plugin afterEvaluate hooks. Each one gets a copy, so that nothing it writes reaches
    // the engine's records; acceptAfterEvaluate says what the engine keeps of what it returns.
    for (const plugin of this.#plugins) {
      const hook = plugin.afterEvaluate;
      if (!hook) continue;
      signal.throwIfAborted();
      const before = result;
      try {
        // A view that refuses every write, over the result as it is: nothing is copied, and a
        // field the hook returns unchanged is the very object of the view.
        const handed = new ViewScope().trapped(before);
        const returned = (
          await this.#sandbox.runHook(
            () => callAsync(hook, plugin.source, [hookView(currentInput), handed]),
            plugin.name,
            'afterEvaluate',
            signal,
          )
        ).value;
        signal.throwIfAborted();
        // It returns annotations, not a result: they are read through the one budget of the
        // evaluation, like every other thing plugin code hands the engine, and merged under its
        // name. The result is not copied.
        result = acceptAfterEvaluate(plugin.name, before, returned, this.#limits, budget).result;
      } catch (error) {
        handleThrown(error);
        signal.throwIfAborted();
        throw new PluginHookError(plugin.name, 'afterEvaluate', error);
      }
      deadline();
    }

    this.#assertRecordRoom(
      currentRules,
      currentInputChars,
      trace.steps.length,
      budget.recordChars,
      charsOfResultOutcomes(result),
    );

    // Step 10: Snapshot — use the rules that actually executed (post-plugin)
    const snapshot = SnapshotSerializer.serialize(
      currentInput,
      currentRules,
      result,
      trace,
      ENGINE_VERSION,
      pluginVersions,
      dslVersions,
      this.#limits.maxRecordLength,
    );

    signal.throwIfAborted();
    await this.#snapshotManager.save(snapshot);

    // Step 11: Return the result; spec dropped `snapshotId`, the proof replaces it
    return result;
  }
}

function replacePending(
  target: PendingRule[],
  additions: readonly PendingRule[],
  settled: readonly Rule[] = [],
): void {
  const settledRules = new Set(settled);
  const byRule = new Map<Rule, PendingRule>(
    target.filter((entry) => !settledRules.has(entry.rule)).map((entry) => [entry.rule, entry]),
  );
  for (const entry of additions) {
    if (!settledRules.has(entry.rule)) byRule.set(entry.rule, entry);
  }
  target.length = 0;
  target.push(...byRule.values());
}

type HookName = 'beforeEvaluate' | 'afterEvaluate';

/** What `onError` is handed when the failure came before the input was copied. */
const ABSENT_INPUT: EvaluationInput = Object.freeze({
  requestId: '',
  data: Object.freeze({}),
  meta: Object.freeze({ tenantId: '' }),
});

/**
 * The input as a hook gets it: the engine's own frozen copy, as it is. The engine holds no `Date`
 * (`meta.effectiveDate` and every `meta.dates.<name>` are canonical strings), so there is nothing to
 * copy: no hook can move a date, and no date is a shared object.
 */
function hookView(input: EvaluationInput): EvaluationInput {
  return input;
}

/** A refusal of the copier for the rules of `evaluate`: `Invalid rules`, with the path. */
const refuseRules: Refuse = (path, reason) =>
  new ValidationError('Invalid rules', [`${path} ${reason}`]);

/** A refusal of the copier for the input of `evaluate`: `Invalid evaluation input`, with the path. */
const refuseInput: Refuse = (path, reason) =>
  new ValidationError('Invalid evaluation input', [`${path === '' ? 'input' : path} ${reason}`]);

/**
 * The caller's input, through the one inbound copier: plain data only, read by descriptor. Its own
 * bounds sit just past those `InputSanitizer` holds the copy to, so that what passes here is
 * measured exactly there: a copy count is never above the count of leaves (a non-empty object
 * counts by its keys there), and a `meta` member is one level below its root. Past them, the same
 * named limit, with the first value past it.
 */
function copyCallerInput(input: unknown, limits: EngineLimits): unknown {
  return copyCallerData(input, '', refuseInput, {
    maxDepth: limits.maxInputDepth + 2,
    maxNodes: limits.maxInputLeaves + 3,
    tooDeep: () => raiseLimit('maxInputDepth', limits.maxInputDepth, limits.maxInputDepth + 1),
    tooLarge: () => raiseLimit('maxInputLeaves', limits.maxInputLeaves, limits.maxInputLeaves + 1),
    notPlain: 'mark',
    handOn: true,
    refuseRoot: true,
    refuseDates: true,
  });
}

/**
 * Each rule given to `evaluate`, through the one inbound copier, in rule mode (B12): a member that
 * is not plain data becomes the engine's marker, which excludes that rule with its pointer; a read
 * that cannot be trusted refuses the call. Bounded per rule by `maxRuleLeaves` and over the list by
 * `maxRuleSetNodes` (the copy counts are never above the counts of the rule reader).
 */
function copyCallerRuleItems(items: readonly unknown[], limits: EngineLimits): unknown[] {
  let total = 0;
  return items.map((item, index) => {
    const nodes = { count: 0 };
    const copy = copyCallerData(item, `rules/${index}`, refuseRules, {
      maxDepth: limits.maxInputDepth,
      maxNodes: limits.maxRuleLeaves,
      tooDeep: () => raiseLimit('maxInputDepth', limits.maxInputDepth, limits.maxInputDepth + 1),
      tooLarge: () => raiseLimit('maxRuleLeaves', limits.maxRuleLeaves, limits.maxRuleLeaves + 1),
      notPlain: 'mark',
      nodes,
    });
    total += nodes.count;
    if (total > limits.maxRuleSetNodes) {
      throw raiseLimit('maxRuleSetNodes', limits.maxRuleSetNodes, total);
    }
    // A rule is a plain object: anything else in the list (a primitive, `null`, a function, a
    // symbol, a list, a `Date`, a class instance, a Proxy) breaks the list itself, and the call is
    // refused with its pointer (B12), never read as a rule.
    const kind = notARule(copy);
    if (kind !== undefined) throw refuseRules(`rules/${index}`, `is not a plain object: ${kind}`);
    return copy;
  });
}

/** What the copy of a rule is when it is not a plain object (its kind), or `undefined`. */
function notARule(copy: unknown): string | undefined {
  if (copy === null) return 'null';
  if (copy === undefined) return 'undefined';
  if (typeof copy !== 'object') return `a ${typeof copy}`;
  const marked = markerKind(copy);
  if (marked !== undefined) return marked;
  if (Array.isArray(copy)) return 'a list';
  if (isDate(copy)) return 'a Date';
  return undefined;
}

/** True when two canonical metas have the same canonical form (a value without one differs). */
function sameCanonical(a: unknown, b: unknown): boolean {
  try {
    return canonicalize(a) === canonicalize(b);
  } catch (thrown) {
    handleThrown(thrown);
    return false;
  }
}

function hookDiagnostic(plugin: PluginHandle, hook: HookName, message: string): Diagnostic {
  return { source: 'hook', plugin: plugin.name, hook, message };
}
