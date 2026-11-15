export { PPEEngine } from './engine/PPEEngine.js';
export type { PPEEngineConfig } from './engine/PPEEngine.js';
export type { Rule, Expression } from './types/rule.js';
export type { EvaluationInput, FactEncoder } from './types/input.js';
export type {
  EvaluationResult,
  UnsealedResult,
  BreakdownItem,
  SkippedRule,
  SkipReason,
  PluginSkip,
} from './types/result.js';
export type { OutputValue, DecisionOutput } from './types/output.js';
export type { RuleState, PendingReason, PendingRule } from './engine/ruleOutcome.js';
export { ERROR_CAUSES } from '@run-iq/spec';
export type { ErrorCause } from '@run-iq/spec';
export { isUndetermined } from './engine/undetermined.js';
export type { UndeterminedResult } from './engine/undetermined.js';
export type { Diagnostic } from './types/diagnostic.js';
export type { DecisionStore } from './types/store.js';
export type { OutputType, CombineStrategy, OutputDeclaration, DecisionProof } from '@run-iq/spec';
export type {
  PPEPlugin,
  PluginContext,
  BeforeEvaluateResult,
  AfterEvaluateResult,
  ModelRegistryApi,
  DslRegistryApi,
  ModelDescriptor,
  DslDescriptor,
} from './types/plugin.js';
export type {
  CalculationModel,
  CalculationOutput,
  ValidationResult,
  ParamDescriptor,
} from './types/model.js';
export type {
  DSLEvaluator,
  DSLCapabilities,
  TruthValue,
  TruthResult,
  DSLSyntaxDoc,
  DSLOperatorDoc,
  DSLExampleDoc,
} from './types/dsl.js';
export type { EvaluateOptions, RuleSetRef } from './types/options.js';
export type { ISnapshotAdapter, Snapshot } from './types/snapshot.js';
export type { EvaluationTrace, TraceStep } from './types/trace.js';
export {
  PPEError,
  RuleConflictError,
  ExceptionPrecedenceError,
  OutputNotFiniteError,
  DecimalPrecisionError,
  InvalidModelError,
  ModelNotFoundError,
  DSLNotFoundError,
  SnapshotFailureError,
  DSLTimeoutError,
  DSLEvaluationError,
  PipelineTimeoutError,
  HookTimeoutError,
  UnexpectedEngineError,
  ValidationError,
  DuplicateRequestError,
  EngineLimitError,
  PluginHookError,
  FrozenViewWriteError,
  EngineConfigError,
  ChecksumMismatchError,
  CallbackError,
} from './errors/index.js';
export {
  ModelRegistry,
  DSLRegistry,
  hydrateRule,
  hydrateRules,
  canonicalStringify,
  hashParams,
  computeRuleChecksum,
  resolveLimits,
  normalizeMeta,
  evaluationDate,
  readsOf,
  buildContext,
  formatPointer,
  parsePointer,
  undetermined,
} from './guardedApi.js';
export { VERSION } from './utils/version.js';
export { DEFAULT_LIMITS } from './limits.js';
export type { EngineLimits, EngineLimitsInput } from './limits.js';
export type { NormalizedMeta } from './input/normalizeMeta.js';
export type { InputSeedConfig } from './input/inputSeed.js';
export { MAX_LISTED_POINTERS } from './context/reads.js';
export type { Reads, ReadsProblem } from './context/reads.js';
export type { ContextBase, ContextInstance } from './context/buildContext.js';
// Plugins import only `core` or `plugin-sdk`: the pointer functions of spec come through here.
export type { JsonPointer } from '@run-iq/spec';
