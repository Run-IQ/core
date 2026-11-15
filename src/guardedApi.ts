import { ModelRegistry as InternalModelRegistry } from './registry/ModelRegistry.js';
import { DSLRegistry as InternalDSLRegistry } from './registry/DSLRegistry.js';
import {
  hydrateRule as hydrateRuleImpl,
  hydrateRules as hydrateRulesImpl,
} from './utils/hydrate.js';
import { canonicalStringify as canonicalStringifyImpl } from './utils/json.js';
import {
  hashParams as hashParamsImpl,
  computeRuleChecksum as computeRuleChecksumImpl,
} from './utils/crypto.js';
import { resolveLimits as resolveLimitsImpl } from './limits.js';
import {
  normalizeMeta as normalizeMetaImpl,
  evaluationDate as evaluationDateImpl,
} from './input/normalizeMeta.js';
import { readsOf as readsOfImpl } from './context/reads.js';
import { buildContext as buildContextImpl } from './context/buildContext.js';
import { formatPointer as formatPointerImpl, parsePointer as parsePointerImpl } from '@run-iq/spec';
import { asExportError, guard } from './errors/guard.js';
import { ValidationError } from './errors/ValidationError.js';
import type { CalculationModel } from './types/model.js';
import type { OutputValue } from './types/output.js';
import type { DSLEvaluator } from './types/dsl.js';
import type { DslDescriptor, ModelDescriptor } from './types/plugin.js';
import type { Rule } from './types/rule.js';
import type { Reads } from './context/reads.js';
import { handleThrown } from './utils/reflect.js';
import { undetermined as undeterminedImpl } from './engine/undetermined.js';

/**
 * The functions and classes the package exports, as callers use them. Each throws engine errors
 * only (frozen, from the exported classes): a bad argument is a `ValidationError` naming the
 * function, never a raw `TypeError`, `Error` or `SpecError` (AI7). The engine's own code calls the
 * unguarded implementations, so that its hot paths pay nothing.
 */
export const hydrateRule = guard('hydrateRule', hydrateRuleImpl, true);
export const hydrateRules = guard('hydrateRules', hydrateRulesImpl, true);
export const canonicalStringify = guard('canonicalStringify', canonicalStringifyImpl, true);
export const hashParams = guard('hashParams', hashParamsImpl, true);
export const computeRuleChecksum = guard('computeRuleChecksum', computeRuleChecksumImpl, true);
export const resolveLimits = guard('resolveLimits', resolveLimitsImpl, true);
export const normalizeMeta = guard('normalizeMeta', normalizeMetaImpl, true);
export const evaluationDate = guard('evaluationDate', evaluationDateImpl, true);
// Only the rule is the caller's data; the DSL and the model are plugin objects, read by the port.
// `readsOf` takes three parameters: its fourth (the crossing of an evaluation) is the engine's own,
// out of reach of a caller.
export const readsOf = guard(
  'readsOf',
  readsOfImpl as (
    rule: Rule,
    dsl: DSLEvaluator | undefined,
    model: CalculationModel<OutputValue> | undefined,
  ) => Reads,
  [0],
);
export const buildContext = guard('buildContext', buildContextImpl, true);
export const formatPointer = guard('formatPointer', formatPointerImpl, true);
export const parsePointer = guard('parsePointer', parsePointerImpl, true);
// A model builds it from its own data: the arguments are copied and a bad one is an engine error.
export const undetermined = guard('undetermined', undeterminedImpl, true);

// The registries the package exports. They do not extend the engine's own classes: each holds an
// engine registry in a WeakMap, out of reach, so that no unguarded method or constructor is on their
// prototype chain. A method called on anything else, a Proxy included (a WeakMap lookup runs no
// trap), is a `ValidationError` naming it; a name that is not a string is refused, named.
const MODEL_REGISTRIES = new WeakMap<object, InternalModelRegistry>();
const DSL_REGISTRIES = new WeakMap<object, InternalDSLRegistry>();

function inner<R>(registries: WeakMap<object, R>, self: unknown, cls: string, method: string): R {
  const found = typeof self === 'object' && self !== null ? registries.get(self) : undefined;
  if (found === undefined) {
    throw new ValidationError(`${cls}.${method} called on something that is not a ${cls}`, [
      `${cls}.${method} must be called on a ${cls}`,
    ]);
  }
  return found;
}

function named(cls: string, method: string, value: unknown): string {
  if (typeof value !== 'string') {
    throw new ValidationError(`${cls}.${method}: argument 0 must be a string`, [
      `/${cls}.${method}/0 must be a string`,
    ]);
  }
  return value;
}

/** Runs a registry method: whatever it throws reaches the caller as an engine error naming it. */
function run<T>(cls: string, method: string, body: () => T): T {
  try {
    return body();
  } catch (error) {
    handleThrown(error);
    throw asExportError(`${cls}.${method}`, error);
  }
}

class ModelRegistry {
  constructor() {
    MODEL_REGISTRIES.set(this, new InternalModelRegistry());
  }
  register(model: CalculationModel<OutputValue>): void {
    run('ModelRegistry', 'register', () =>
      inner(MODEL_REGISTRIES, this, 'ModelRegistry', 'register').register(model),
    );
  }
  describe(name: string): ModelDescriptor {
    return run('ModelRegistry', 'describe', () =>
      inner(MODEL_REGISTRIES, this, 'ModelRegistry', 'describe').describe(
        named('ModelRegistry', 'describe', name),
      ),
    );
  }
  describeAll(): ReadonlyArray<ModelDescriptor> {
    return run('ModelRegistry', 'describeAll', () =>
      inner(MODEL_REGISTRIES, this, 'ModelRegistry', 'describeAll').describeAll(),
    );
  }
  // B30: `get` and `getAll` hand out frozen descriptors, as the facade a plugin gets does: never a
  // registered object, a function or a live `Map`.
  get(name: string): ModelDescriptor {
    return run('ModelRegistry', 'get', () =>
      inner(MODEL_REGISTRIES, this, 'ModelRegistry', 'get').describe(
        named('ModelRegistry', 'get', name),
      ),
    );
  }
  has(name: string): boolean {
    return run('ModelRegistry', 'has', () =>
      inner(MODEL_REGISTRIES, this, 'ModelRegistry', 'has').has(
        named('ModelRegistry', 'has', name),
      ),
    );
  }
  getAll(): ReadonlyArray<ModelDescriptor> {
    return run('ModelRegistry', 'getAll', () =>
      inner(MODEL_REGISTRIES, this, 'ModelRegistry', 'getAll').describeAll(),
    );
  }
}

class DSLRegistry {
  constructor() {
    DSL_REGISTRIES.set(this, new InternalDSLRegistry());
  }
  register(evaluator: DSLEvaluator): void {
    run('DSLRegistry', 'register', () =>
      inner(DSL_REGISTRIES, this, 'DSLRegistry', 'register').register(evaluator),
    );
  }
  describe(dsl: string): DslDescriptor | undefined {
    return run('DSLRegistry', 'describe', () =>
      inner(DSL_REGISTRIES, this, 'DSLRegistry', 'describe').describe(
        named('DSLRegistry', 'describe', dsl),
      ),
    );
  }
  describeAll(): ReadonlyArray<DslDescriptor> {
    return run('DSLRegistry', 'describeAll', () =>
      inner(DSL_REGISTRIES, this, 'DSLRegistry', 'describeAll').describeAll(),
    );
  }
  get(dsl: string): DslDescriptor | undefined {
    return run('DSLRegistry', 'get', () =>
      inner(DSL_REGISTRIES, this, 'DSLRegistry', 'get').describe(named('DSLRegistry', 'get', dsl)),
    );
  }
  has(dsl: string): boolean {
    return run('DSLRegistry', 'has', () =>
      inner(DSL_REGISTRIES, this, 'DSLRegistry', 'has').has(named('DSLRegistry', 'has', dsl)),
    );
  }
  getAll(): ReadonlyArray<DslDescriptor> {
    return run('DSLRegistry', 'getAll', () =>
      inner(DSL_REGISTRIES, this, 'DSLRegistry', 'getAll').describeAll(),
    );
  }
  versions(): Record<string, string> {
    return run('DSLRegistry', 'versions', () =>
      inner(DSL_REGISTRIES, this, 'DSLRegistry', 'versions').versions(),
    );
  }
}
Object.defineProperty(ModelRegistry, 'name', { value: 'ModelRegistry' });
Object.defineProperty(DSLRegistry, 'name', { value: 'DSLRegistry' });
export { ModelRegistry, DSLRegistry };
