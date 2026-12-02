import type { DSLEvaluator } from '../types/dsl.js';
import { DSLEvaluationError } from '../errors/DSLEvaluationError.js';
import { HookTimeoutError } from '../errors/HookTimeoutError.js';
import type { PPEError } from '../errors/PPEError.js';
import { handleThrown } from '../utils/reflect.js';
import { isPromiseBreach } from '../engine/pluginPort.js';

// The evaluation errors whose cause was a promise the evaluator returned: known by identity.
const PROMISED = new WeakSet<object>();

/** True when `error` was raised because a DSL returned a promise (never decided by its text). */
export function returnedPromise(error: unknown): boolean {
  return typeof error === 'object' && error !== null && PROMISED.has(error);
}

export class PluginSandbox {
  constructor(
    private readonly hookTimeout: number = 500,
    private readonly dslTimeout: number = 100,
  ) {}

  /**
   * Runs a plugin hook; past the hook timeout, rejects with `HookTimeoutError`. When `signal`
   * aborts first, rejects with its reason and clears the timeout timer at once.
   */
  async runHook<T>(
    fn: () => T,
    pluginName: string,
    hook: 'beforeEvaluate' | 'afterEvaluate',
    signal?: AbortSignal,
  ): Promise<T> {
    return this.withTimeout(
      fn,
      this.hookTimeout,
      () => new HookTimeoutError(pluginName, hook, this.hookTimeout),
      signal,
    );
  }

  /**
   * Runs a DSL evaluator, whose contract is synchronous: the engine does not wait for it (a
   * promise it returns is a breach of the port, handled there) and no timer can interrupt it. The
   * answer comes back in a box (`{ answer }`): a promise resolved with a value a plugin made would
   * read its `then`, outside the port. Whatever it throws, an engine error a plugin built
   * included, is a failure of the evaluator.
   */
  async runDSL(
    evaluator: DSLEvaluator,
    expression: unknown,
    context: Record<string, unknown>,
    form: 'evaluate' | 'evaluateTruth' = 'evaluate',
  ): Promise<{ answer: unknown; elapsedMs: number; limitMs: number }> {
    try {
      // The call is timed with the global clock, read when the call is made (M2, D-10): an
      // answer that came back past `timeout.dsl` is discarded by the caller. A call that throws
      // is a fault whatever its duration.
      const start = performance.now();
      const answer =
        form === 'evaluateTruth'
          ? this.truthOf(evaluator)(expression, context)
          : evaluator.evaluate(expression, context);
      return { answer, elapsedMs: performance.now() - start, limitMs: this.dslTimeout };
    } catch (error) {
      handleThrown(error);
      const failure = new DSLEvaluationError(evaluator.dsl, error);
      if (isPromiseBreach(error)) PROMISED.add(failure);
      throw failure;
    }
  }

  private truthOf(evaluator: DSLEvaluator): NonNullable<DSLEvaluator['evaluateTruth']> {
    const truth = evaluator.evaluateTruth;
    if (typeof truth !== 'function') {
      throw new TypeError(`DSL evaluator "${evaluator.dsl}" has no evaluateTruth`);
    }
    return truth.bind(evaluator);
  }

  private withTimeout<T>(
    fn: () => T | Promise<T>,
    timeoutMs: number,
    timedOut: () => PPEError,
    signal?: AbortSignal,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        settle();
        reject(timedOut());
      }, timeoutMs);
      const onAbort = (): void => {
        settle();
        reject(signal?.reason);
      };
      const settle = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });

      Promise.resolve()
        .then(() => fn())
        .then((result) => {
          settle();
          resolve(result);
        })
        .catch((error: unknown) => {
          settle();
          reject(error);
        });
    });
  }
}
