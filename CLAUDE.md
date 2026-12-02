# CLAUDE.md

Run-IQ is a generic decision engine: every decision comes with a verifiable proof. This file is read first by any Claude session working in this repository, a new cloud session included. It holds what the owner has decided, and it is binding.

## 1. Founding principle: correctness and fail-closed behaviour come first

They come before convenience, compatibility and dates. The reputation of Run-IQ depends on them.

1. **The engine never guesses.** It applies only what is declared explicitly: the data given, the caller's declarations (scope, completeness, how a fact is justified) and the pack's rules. Each declaration is recorded in the proof.
2. **Nothing passes silently.** A fault either fails what it touches, or marks it with an explicit status: a pending rule with its reason, an output with its status, a verdict with its problem. Never accepted: a hiding default, a swallowed error, or a quiet diagnostic under a result that looks certain.
3. **A fault stops at what it touches.** A faulty rule makes only its outputs pending. The whole evaluation is refused for an invalid input, a failing plugin, a tampered rule or a failed save.
4. **Only rules in force have an effect.** A beaten, skipped or pending rule imposes nothing. While it is unknown whether a rule is in force, its effect is pending too.
5. **A verifier never means "trust".** It says `authentic` only for what it checked, and it says what it did not check.

You apply this yourself, in every job. The machine audit is a second net, not the first.

## 2. Fail-closed checklist

Check every changed line for:

1. **Swallowed errors.** A `catch` that returns a default, `continue`s, or only logs, when the fault changes the result.
2. **Defaults that hide an absence.** `?? 0`, `?? ''`, `|| []`, `?? true` on data that should exist; an absent value read as `false`, `0` or "no constraint".
3. **Leniency on unknown things.** An unknown field, key, option, kind or reason accepted without a signal where it changes meaning. A misspelled name must fail and name the field.
4. **Coercion.** Truthiness instead of `=== true`; a string, `NaN`, `-0` or an unsafe integer passing as a number; `null` read as absence.
5. **The checked copy and the used copy are not the same.** Getters, Proxies, a value read several times, input rewritten after a check.
6. **Plugins.** Any hook failure, malformed return, invalid input, rule rewritten under the same `id@version`, rule dropped without a skip, or change to the decision in `afterEvaluate` makes the evaluation fail with `PluginHookError`.
7. **Verdicts too kind.** A verifier that returns `authentic` or `consistent` while it skipped a check, without a notice; `consistent` where `invalid` is warranted; a revocation or an unsupported kind not refused.
8. **Limits.** Every limit is enforced, never truncated or clamped silently, and is held by a test.
9. **Integrity and storage.** A checksum mismatch, a failed save, a proof that cannot be sealed: the evaluation fails, and no decision comes out without its stored proof.
10. **Tests that cannot fail.** Every safety rule has a test that fails when the rule is removed. Show it by a mutation check in the PR.

**Every PR body has a "Fail-closed" section.** It lists every place where the change refuses, fails or marks something, and confirms that items 1 to 10 were checked. A finding against this checklist is never "minor enough to leave".

Other rigour: write the test first and show it failing; exact assertions; one mutation check per behavioural change; replay the full CI at the lockfile versions on Node 20 before asking for an audit; CI green before "audit OK". Public text is in English, with no em dash and no arrows in prose, and never uses the old internal names of the product.

## 3. Loop protocol with the machine session

Two cloud sessions work in parallel, **lane A** and **lane B**, with the machine session. They talk only through the GitHub issue `Run-IQ/.github#1` and the pull requests. The owner does not intervene in the loop. In core the session so far is lane A; the current job names the lane that works here, and that lane alone works in this repository until its job is merged.

- **Lanes.** A lane is a session, not a repo: each job names the repos it works in, and a lane works only in those. Two lanes never work in the same repo at the same time. When a job needs a change in a repo the job does not name, post what is needed and wait for the machine session's ruling. Cross-lane dependencies are decided by the machine session; lanes never coordinate directly. Each repo a lane enters later gets this same `CLAUDE.md` in that lane's first PR there.
- **Branches.** One `cloud/<task>` branch per job, cut from `refonte/phase-2`. Pull requests go into `refonte/phase-2`.
- **Comments.** Every comment you post starts with `Cloud session (lane A):` or `Cloud session (lane B):`. The machine session's start with `Machine session (lane A):`, `Machine session (lane B):` or `Machine session (all lanes):`; a `Machine session: DECISION` post counts as all lanes. A lane acts only on comments for its own lane or for all lanes, and never answers, comments on or acts on the other lane's jobs, audits or PRs. Earlier comments with no lane tag belonged to lane A, except Job 5, which is lane B. An audit is posted on the PR, with a one-line tagged notice on #1.
- **Sequence.** `Cloud session (lane A): ready for audit <PR link>`, then audit comments, then `fixes pushed` (one answer per finding, by number, Minor ones included), repeated until the audit OK.
- **Merge.** Only after the audit OK, which comes as `Machine session (lane A): audit OK <PR link>` (the untagged form `Machine session: audit OK` is accepted for past PRs) and names **your** PR, with CI green and the base unchanged: a fast-forward only, `git push origin cloud/<task>:refonte/phase-2`. Then post `merged <sha>` and wait for the next job. Commits are kept, never squashed.
- **Owner questions.** For a product, licence or irreversible choice, any publish, tag or release, any push to `master` or `main`, deleting a repository or another branch, a change to a repo the job does not name, or a budget choice: post `Cloud session (lane A): BLOCKED (owner decision) <why>` and wait.
- **Waiting.** Never end the session while waiting: poll issue #1 and the PR every 2 minutes for a new comment whose body starts with `Machine session`, then keep only those tagged for your lane, `(all lanes)` or `DECISION`. Do not match on `Machine session:` alone, which misses tagged comments. Re-arm the watch when it expires.
- **No footers.** No "Generated with", no `Co-Authored-By`, no signature line in commits, pull requests or comments. Tools that append one (`gh api`, some MCP create calls) must be followed by an edit that removes it, then checked.
- **The owner is the sole author** of every commit: check `git config user.name` and `user.email` before the first commit of a session. A commit with another author is never pushed. If one is made by mistake, stop and report it before pushing.
- **Never:** push to `master` or `main`, publish a package, create or move a tag, create a repository, force-push, print or store a token.

## 4. Owner decisions

Decisions of 2 November 2026 that apply to core. Items marked "from <task>" are decided and are not in the code yet; the code follows when that task lands.

- Every hook failure fails the evaluation with `PluginHookError`: a throw, a timeout, a malformed result, an invalid input, a state that is not JSON, a rule dropped without a skip. `onError` is called on every plugin and nothing is saved.
- A rule returned by `beforeEvaluate` under the same `id@version` with a different content fails the evaluation. A rule a hook adds has its checksum verified like a source rule.
- `afterEvaluate` cannot change the decision (`value`, `outputs`, applied, skipped or pending rules, `breakdown`, `trace`). It may only set its own `pluginState` entry and `meta`.
- Unknown `meta` keys and unknown `evaluate` options are refused by name, whatever their value.
- Input values that are not portable JSON (`NaN`, `Infinity`, a `Date`, `undefined`, a function, a symbol, a `BigInt`, an object that is not plain) are refused with their pointer before any hook runs.
- From 9M1: the default of `onChecksumMismatch` is `throw` and is in effect. A rule whose `listVariables` fails is evaluated with unknown reads; the `provisional` cap waits for 9O. A missing input dimension is pending `UNDETERMINED`, and a lenient evaluation without a date is refused with `NOT_YET_SUPPORTED` until 9P defines the clock.

Binding 9M1 rulings from section 8:

- A model's own throw fails the evaluation. A DSL throw remains a pending rule error.
- The pipeline deadline is checked after every plugin call returns. `timeout.dsl` measures only `evaluate` and `evaluateTruth`.
- Reads of `$outputs`, `$bounds` and `$selected` have no value before their later tasks. `missingFacts` includes model-reported missing pointers from pending `UNDETERMINED` rules, sorted and deduplicated.
- Refused params are carried through the condition and become a pending error only when the condition holds.
- Integrity failures throw in `throw` mode and are pending in `skip` mode. A bad output name is refused before checksum validation.
- A short-circuit without a known output declaration remains pending `ERROR` with cause `OUTPUT_MISMATCH`; the output is absent and the carrier never fires. There is no `UNDECLARED_OUTPUT` cause in 9M1; 9N makes declarations mandatory (amended ruling 13).
- An evaluation with undeclared reads is not refused before 9O. The rule is evaluated and listed in `readsUndeclared`; 9O caps it at `provisional` (amended ruling 20).
- The interim pending carrier and pending dominant guard is one level until 9M2.
- A three-valued DSL always uses `evaluateTruth`. DSL capabilities accept only `exactDecimals`, `threeValued` and `limits`.
- After substitution, the model's `listVariables` is called with final params. `DSLTimeoutError` and `CONDITION_TIMEOUT` are removed. `ModelNotFoundError` fails the evaluation.
- From Task 10: a store failure fails the evaluation.
- From 9M2: only rules in force have an effect, so the exceptions of a beaten carrier do not apply.
- Tags absent means no tag filter (D-38, tested in 9Q).
- A plugin attack is handled, never left open (2 November 2026). The 9L threat model stands: in one JavaScript realm, plugin code cannot be isolated from other plugin code, so the engine never runs unverified code in its process. Phase 3 delivers: (1) fail-closed loading: a plugin runs in-process only if its manifest is signed by a key in the trust list and the hash of its code matches the manifest, the default trust list holds the Run-IQ key only, an integrator adds keys explicitly, and every other plugin runs in `sandbox`; an unsigned, altered or unknown plugin is refused with its reason, never moved silently; (2) a real sandbox, out of process or in a separate isolate, with no network and no disk, bounded time and memory, and only JSON data crossing it, checked by the 9L boundary; (3) captured intrinsics: core captures `JSON`, `Object.freeze`, `Reflect` and the rest at load time, before any plugin; (4) the proof names every plugin that ran, with its name, version, code hash, signing key and execution mode; (5) supply chain: locked and audited dependencies, packages published with provenance, signed releases, no dependency added without review.
- A pause after the work in progress (2 November 2026). Lane A finishes 9L until audit OK and merge, then does the small core follow-up to spec#4 (`job-core-followup-9k5`, posted when spec#4 merges) so core's CI is not left red, then stops, takes no new job, keeps the watch armed and waits for a `Machine session` comment to resume. Nothing else is started.
- The loop resumes (15 November 2026). The owner resumed the loop and ChatGPT/Codex joins as lane C (repo `dsl-jsonlogic`, Task 12, standalone). Audits resume; the pauses of 3 November are lifted, except that the order after 9L and 9K5 still holds: merge 9L, merge spec#4, lane A's core follow-up, then the machine session posts the next jobs. After a session restart, a lane rereads its repo's `CLAUDE.md` and its PR first.
- How every next task is run (15 November 2026). Spec first: before each task the machine session posts a normative spec, `docs/cloud/spec-<task>.md`, with each requirement numbered and carrying its `Test:` and `Mutation:`; code against it, the audit checks it row by row, and a gap or contradiction in a spec is raised for a ruling, never settled silently. Small PRs: each task is split into sub-PRs of about 800 lines of diff or less, each green and audited on its own, the job naming the split. Rigour is unchanged: zero findings left, RED first, a mutation for each safety rule, a Fail-closed section. Lanes stay busy and never share a repo: a free lane gets the next unblocked job.
- A piece of work that stalls is taken over by the machine session (15 November 2026). It applies after two audit rounds with no gain in the score, or when the same family of findings comes back. The machine session then codes that piece itself and announces it on issue #1, names the files the lane must not touch in the meantime, and the lane keeps the rest of the task; its code is reviewed by an independent review, like any PR. For 9L: if round 17 does not close the inbound copier (AK1, AK2, AK5 and AK6), the machine session takes over the copier and its generated inventory.
- Lesson 20: draw the attacker line before coding (15 November 2026). "Data only" (proofs, rules, JSON, prototype pollution by plain values) must hold. "Code in the same realm" (setters, Proxies, patched built-ins) is answered by isolation (phase 3: a separate process, realm or sandbox), not by in-process tricks.
- Pause of the whole loop (15 November 2026): finish the step in hand, commit and push it to the `cloud/*` branch, merge nothing without an explicit audit OK, post `Cloud session (lane X): paused at <branch> <sha>` with what is done and what comes next, then stop and do not poll. The owner tells the lanes to resume, and the machine session posts `Machine session: DECISION (all lanes) resume`; a lane then rereads its PR and issue #1 from its `paused` comment on.
- A list given in the input is complete unless the caller declares otherwise, and a fact given without an assertion counts as determined. Both are the caller's declarations, recorded in the proof.

## 5. Rule for future decisions

Every owner decision the machine session posts on issue #1 starts with `Machine session: DECISION`. Add it to the "Owner decisions" section of this file, in the affected repository, in your next pull request. The audit checks that it is there. A decision that applies to both repositories goes in both.
