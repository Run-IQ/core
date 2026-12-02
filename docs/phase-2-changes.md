# Phase 2 changes in core

This document is owned by the lane that works in core. The `phase-2-changes` text of `@run-iq/spec`
links here and is not edited from core.

## Threat model of the plugin boundary

The boundary sits between the engine and plugin code (hooks, models, DSLs).

- It protects data, completely: the caller's input and rules, the ledger of the rules that were
  given, the per-evaluation snapshot of the registries, every value a model or a DSL returns, the
  decision, the record, and the error the caller receives. Plugin code changes none of them except
  through the documented channels: what a hook returns and what a model or a DSL returns, each read
  once and checked.
- It does not isolate code from other code in one JavaScript realm. One plugin changing another
  plugin's closure, its `this` state or its prototype, or patching globals, is out of the engine's
  reach (probes Vf, Vf3, Vj). Installing an in-process plugin means trusting its code.
- Phase 3 answers that: a `sandbox` (out of process or in a separate realm, with no network and no
  disk, bounded time and memory, only JSON crossing it), signed loading with a default trust list,
  capture of the intrinsics by core before any plugin, and the identity of each plugin that ran
  (name, version, code digest, signing key, mode) in the proof.

## Models and DSLs receive strings

The engine holds no `Date`. Every date in a rule (`effectiveFrom`, `effectiveUntil`, `params`,
`condition.value`, extension fields) is converted at entry to its canonical instant string, with the
checksum unchanged, and an invalid `Date` is refused with its pointer. Models and DSLs receive those
strings and write-trapping views, never a `Date` object.

## 9M1, sub-PR 1: outcome types and texts

- **Removed, no backward compatibility (ruling 22):** the skip reason `CONDITION_TIMEOUT` and the error
  class `DSLTimeoutError` (its file, its two exports, its entries in the tests). `timeout.dsl` is
  measured and reported as a pending `ERROR` with the cause `TIMEOUT` in sub-PR 2.
- **Deprecated for plugins:** `DSL_ERROR`, `DSL_NOT_FOUND`, `INVALID_PARAMS`, `CHECKSUM_MISMATCH`,
  `INVALID_RULE`, `OUTPUT_MISMATCH` and `MODEL_ERROR` stay in `SkipReason` and are marked
  `@deprecated`: core reports each as a pending `ERROR` from sub-PR 2 on. A plugin skips with
  `PLUGIN` only.
- **New in the result types:** `SkippedRule.proofDetail` (required: the engine's own text, built from
  labels, names, pointers, codes and the rule's own bounds, never an input value and never a plugin's
  words), `PluginSkip` (what a hook returns: no `proofDetail`), `PendingRule` and the result fields
  `pendingRules` and `readsUndeclared`, `DecisionOutput.status`, `value?` and `pending`. Every output is
  `determined` with `pending: []` in this sub-PR. A migration: a test that compared a skip or an output
  with an exact object now has the two new members.
- **New for DSLs and models:** `DSLEvaluator.evaluateTruth`, `TruthValue`, `TruthResult`;
  `capabilities` is validated at registration with a strict key list (`exactDecimals`, `threeValued`,
  `limits`, a plain object of identifier names with positive safe integers, frozen; a DSL with `threeValued: true` must have `evaluateTruth`); `undetermined(missing, reason?)`
  and `isUndetermined` for a model that cannot compute for want of facts.
- **Exports:** `RuleState`, `PendingReason`, `PendingRule`, `ERROR_CAUSES` and `ErrorCause` (spec's, the
  same frozen object), `TruthValue`, `TruthResult`, `UndeterminedResult`, `PluginSkip`.

## Open items for later tasks

- G-1 bench figure (D-26), measured by `bench/g1.mjs` (`npm run build`, then `node bench/g1.mjs`): 100 000 transactions, one `evaluate` each, against 20 rules, with the default limits (this shape reaches none of them) and every guard of the boundary on. **114.8 s in total, 1.148 ms per transaction, 871 transactions per second, peak memory 127 MiB** (2 000 000 rule evaluations), on a shared cloud virtual machine (Intel Xeon @ 2.10 GHz, 4 cores, 16 GiB, linux x64) with Node v20.19.0. The audit's own run on another machine gave 0.688 ms per transaction and a 135 MB peak. This measures 100 000 separate evaluations; the single-evaluation form over a collection (the plan's G-1) is measured again in Task 9R1, when collections exist. One run, one machine: the figure is a measurement, not a guarantee.
- D-39: a rule whose reads are unknown (a DSL or model without `listVariables`, or a failing one) is
  reported with `declared: false` and a diagnostic. It is still evaluated in 9M1 and its output
  remains determined. 9O adds the provisional cap. `FiscalPlugin.beforeEvaluate` meta-rules depend
  on it.
- The seven inert limits (`maxInstances`, `maxCollectionLength`, `maxStrata`, `maxSegments`,
  `maxRecursionDepth`, `maxReferentialNodes`, `maxGroupDepth`) are enforced by their own tasks.

## 9M1, sub-PR 2: validation and condition faults are pending

A fault of one rule makes that rule pending, never excluded and never false, and the output it feeds is undetermined (`status: 'undetermined'`, no `value`, `result.value === undefined` when the output is `value`).

- `onChecksumMismatch` defaults to `throw`: a given rule whose checksum differs, or that is malformed, rejects `evaluate` with `ValidationError` (the slot and the label in its reasons) before any hook. With `skip`, the rule is pending `ERROR` (`CHECKSUM_MISMATCH`, `INVALID_RULE`). A rule fault found after integrity (a window or a dimension spec refuses) is pending `INVALID_RULE` in both modes. An unreadable `output` is refused in both modes.
- A condition is pending `ERROR` when its DSL is not registered (`DSL_NOT_FOUND`), throws, returns a promise, writes into its input, returns a verdict past a bound or an unreadable one, or returns anything but `true` or `false` (`DSL_ERROR`, no truthiness), or takes longer than `timeout.dsl` by `performance.now()` (`TIMEOUT`). `proofDetail` never holds the DSL's text.
- Reads are asked once per rule that reaches the condition stage, for the DSL and for the model. A two-valued DSL is never called for a condition that reads an absent declared fact: the rule is pending `UNDETERMINED` with the absent reads. A three-valued DSL is called through `evaluateTruth`. A read of an engine variable that is not available (`/$params`, `/$item`, `/$foo`) or of a `-` index is pending `INVALID_RULE`. `$outputs`, `$bounds` and `$selected` members are absent until 9N and 9O.
- `readsUndeclared` lists the rules whose reads are unknown (no `listVariables`, a failing one, or a model without one). In 9M1 their outputs stay determined (stated gap).
- `ChecksumMismatchError` is removed (core never throws it): a checksum mismatch in `throw` mode is a `ValidationError` (`Checksum mismatch for rule R1@1`, reasons `rules/0 R1@1: checksum does not match its content`).
- `timeout.dsl` is validated as a positive finite number at construction (a whole number of milliseconds up to 2147483647, as the other timeouts), by `EngineConfigError`.
- A fired exception carrier is in `appliedRules`, with no breakdown item and no trace step; a pending carrier feeds no output.
- Still exclusions until sub-PR 3: params refused by a model (R18), and the execution stage faults (R33 to R39). The source check names those files.

## 9M1, sub-PR 3: execution faults are pending

The stages after the condition now follow the same rule: a fault of one rule makes that rule pending, and the output it feeds is undetermined.

- Params a model refuses (`validateParams` false, or a contract breach) are an after-condition cause (R18): the rule stays valid and goes through the hooks unchanged; once its condition holds it is pending `INVALID_PARAMS` or `MODEL_ERROR` without `calculate` being called, and its exceptions still fire (R30). A false condition excludes it `CONDITION_FALSE`. A rule a hook adds is still refused at once, as a hook failure.
- A substitution whose target has params that are not a plain object makes the target pending `INVALID_PARAMS` and lists it as affected (R31, M4); a merge the model refuses is pending too.
- A carrier whose short-circuit names an output no rule in play declares, whose value the declaration refuses, or that the rules in play declare differently is pending `OUTPUT_MISMATCH` and fires none of its exceptions; the output is undetermined when its declaration is known (R33).
- A model's write into its input or an output past a per-value bound is pending `MODEL_ERROR` (R34); a throw of `calculate` still fails the evaluation (R35).
- A value that is not JSON, cannot be copied, or that the declaration refuses is pending `OUTPUT_MISMATCH` (R36); a model output with keys other than `value` and `detail` is pending (R37); a rule feeding `value` with a non-number declaration is pending and not computed (R38); candidates of one output with different declarations are all pending, not computed, and the output is undetermined with the first candidate's type and combine (R39).
- `proofDetail` for these rows names the model, the rule and the limit or type, never a value or the model's words.
- No deprecated exclusion reason is written by core any more (MC4 has no allowed file).

## 9M1, sub-PR 5: three-valued models, exact sums, the pipeline deadline and the interim guard

- A model may answer `undetermined(missing, reason?)` (R40): the rule is pending `UNDETERMINED`, `missing` sorted and unique, `detail` `model amount returned undetermined: <reason>`, `proofDetail` without the reason. The engine reads the marked value once, before anything else reads it, through `readUndetermined`: only `missing` (at most `MAX_LISTED_POINTERS` pointers, each held to `maxStringLength`, no `-` segment) and `reason`, own data members only, counted in the joint budget. A malformed marked value is pending `OUTPUT_MISMATCH`. An object `{ missing: [] }` without the marker is an ordinary value.
- A model that declares a read of `/$outputs/<x>` is not called: no output has a value before the models run, so the rule is pending `UNDETERMINED` (R41, D-33). Reads of `$bounds`, `$selected` and of absent facts never block the call.
- `missingFacts` is the sorted, unique union of the absent declared condition reads and the `missing` of every pending `UNDETERMINED` rule (R46).
- A `number` `sum` is exact: every partial sum, with spec's decimal arithmetic, then the output's rounding, then the nearest number, never `-0` (R42, M5). `floatSum` and its 20-digit precision are removed. Cases whose value changes: any sum whose partial sums need more than 20 significant digits (`1e20 + 0.1 - 1e20` was `0`, it is `0.1`).
- `timeout.pipeline` is also checked after each plugin call returns (hook, DSL, model, `validateParams`, `listVariables`): past it the evaluation rejects `PipelineTimeoutError`, nothing is saved, `onError` is called. `calculate` has no timeout of its own (R43).
- Interim guard (R32): a carrier that is pending makes the rules it would have inhibited or substituted pending `PENDING_CARRIER` (and a carrier so made pending fires nothing in turn), and a rule of a dominance group below a pending member of higher or equal priority is pending `PENDING_DOMINANT`. 9M2 replaces this wholesale.
- A lenient evaluation without an evaluation date is refused with `NOT_YET_SUPPORTED` until 9P defines the clock. Migration: callers must provide `meta.effectiveDate` or `meta.dates.effective`; the engine never guesses the current date.
- A rule whose dimension key is absent from the input is pending `UNDETERMINED` with its `/$dimensions/<key>` missing pointer. Migration: provide every dimension required by the rules, or handle the pending result instead of treating it as a mismatch.
- After substitution, the model's `listVariables` is called again with the final params; its new reads are checked by R26, R27 and R41 and contribute to `readsUndeclared` (ruling 19).

### Known gaps of 9M1 sub-PR 5 (DOC6)

- The interim guard (R32) is one level: a pending carrier makes the rules it would have changed pending, and a pending dominant (known before execution, or ended pending in execution) makes the rule below it pending, but nothing goes further. 9M2 replaces it wholesale.
- A rule whose reads are not declared (`readsUndeclared`) is still `determined` in 9M1; 9O caps it.
- `number` sums are spec's own `sumNumbers` (R42): one implementation with its verifier.

## 9M2, sub-PR 1: settlement and stratification

- `src/engine/settlement.ts` is a pure least-fixed-point implementation of F1 and F2. It accepts rules in play with their three-valued condition `c` and an optional set of failed computations, and returns each rule's state, winner or holder, `force`, `fire` and `effect`. It calls no plugin and reads no clock. Its dependency work list is independent of input order.
- Evaluation does not use settlement in this sub-PR. `ExceptionProcessor` and `DominanceResolver` remain the deciding stages until 9M2 sub-PR 2.
- F5 checks the same real selectors used by settlement before the first DSL call. A cycle raises the exported `StratificationError` and stops the evaluation with no DSL call.
- F5 reports cyclic strongly connected components as `StratificationError.ruleIds`, using sorted
  `id@version` labels. A carrier that depends on a cycle is not itself reported. For example, a
  loop `A@1` and `B@1` plus a later carrier that inhibits `A@1` is refused with
  `ruleIds: ['A@1', 'B@1']`; two same-priority carriers that short-circuit the same output are an
  accepted tie because only the preceding rival is read.
- F9 runs the independent reference and seeded oracle on 20,000 sets in the fast suite, including the F1 and F2 checks and order permutations. Short-circuit output checks, throw mode and proof records wait for sub-PR 2. Failed-computation propagation waits for sub-PR 3.
