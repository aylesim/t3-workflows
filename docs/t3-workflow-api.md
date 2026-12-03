# T3 workflow API notes

These notes record what this repository relies on. They were checked against the installed build and
the official documentation on 2026-11-28. Treat the installed build and
[`skills/t3-workflows/SKILL.md`](https://github.com/pingdotgg/t3code/blob/main/skills/t3-workflows/SKILL.md)
as the source of truth; this page is a working summary, not a replacement.

- Installed build: `t3 v0.1.14-nightly.20261128.5385` (T3 Code Nightly).
- Official user docs: <https://github.com/pingdotgg/t3code/blob/main/docs/user/workflows.md>.
- Official authoring skill: <https://github.com/pingdotgg/t3code/blob/main/skills/t3-workflows/SKILL.md>.

## Definition and discovery

- A workflow is `T3.workflow(name, options, body)`. `name` and the integer `version` identify one
  body; the pair must be unique across all files.
- Files live in `~/.t3/workflows/` or in `$T3CODE_WORKFLOWS` (a folder or a single file). The server
  watches the folder and reloads valid changes. Names may use letters, digits, `-`, `_` and `.`;
  dot-files and subfolders are ignored.
- Workflow files are not type-checked and run with Node's type stripping: only erasable TypeScript.
  `enum`, `namespace` and parameter properties are out.
- `T3`, `Effect`, `Schema`, `Option`, `Duration` and `Schedule` are globals. Importing `effect`
  loads a second runtime and must never be done. Node built-ins and local helper imports are fine;
  helper changes need a server restart.
- A file may call `T3.workflow(...)` several times. The default export may also be a definition or a
  list of definitions; exporting anything else is a load error.
- A failed edit keeps the file's last good version running. Removing a version with unfinished runs
  is refused. Bump `version` when changing a body that still has live runs.

## Execution and persistence

- The body runs on Effect v4 and is replayed from the top after a wake or restart. Completed named
  primitives return their stored values.
- Every named primitive is a journal key and must be unique within a run, across kinds. Loops need
  distinct names.
- Side effects, I/O, clock reads, randomness and store/API reads belong inside `step` or `onEnd`.
  Code between primitives must be deterministic given the payload and earlier results.
- Completed steps are persisted. A failed code step pauses the run and retries after 5, 20 and 80
  minutes by default (`resumeAfter`), or immediately on `t3 workflow resume`.
- Payloads and step results must encode as JSON and fit their schemas.

## Primitives

| Call | Purpose |
| --- | --- |
| `step(name, { returns, retry? }, effect)` | One journaled code step. Failure pauses the run. |
| `step.try(...)` | Same, but returns `{ outcome, reason }` instead of pausing. |
| `agent(name, options)` | One agent turn in a thread. Returns `{ value, thread }`. Failure pauses. |
| `agent.try(...)` | Same, but returns failure as data. |
| `ask`, `wait`, `sleep` | Human question, signal wait, durable sleep. |
| `invoke(name, workflow, payload, { key? })` | Run a child workflow and wait for it. |
| `within(pool, { limit }, body)` | Shared concurrency pool; `limit: 1` is a lock. |
| `title`, `tags`, `subject`, `stop`, `skip` | Run metadata and controlled endings. |
| `store`, `signal`, `signalAll`, `start`, `runs`, `cancel` | Inside `step` / `onEnd` only. |

Parallel work is ordinary Effect: `Effect.all([...], { concurrency: n })`, optionally inside
`within`. Whole-workflow caps use the `concurrency` option.

## Agent steps

```ts
const result = yield* agent("explore", {
  project: "/abs/path",            // registered project folder or project id
  model: { instanceId, model, options: [{ id, value }] },
  returns: Schema.Struct({ ... }), // optional structured result
  interactionMode: "plan",         // or "default"
  runtimeMode: "approval-required",// or "full-access" | "auto" | "auto-accept-edits"
  workspace: { type: "root" },     // or { type: "worktree", ... }
  timeout: "20 minutes",
  title: "...",
  brief: "...",
});
```

- Each step starts an ordinary T3 thread, hidden from thread lists. Open it from the run to inspect
  or steer the agent. Pass `thread: earlier.thread` to continue a thread; a continued thread keeps
  its original model, workspace and modes, so those options are refused.
- `model` is `{ instanceId, model, options? }`. `instanceId` is a provider instance id such as
  `opencode` or `codex`; `model` is the provider's model slug (for OpenCode this is the familiar
  `provider/model` slug, for example `commandcode/deepseek/deepseek-v4.1-flash`). Options are
  `[{ id, value }]`, for example Codex `reasoningEffort`.
- If `model` is omitted, the project's default is used. Model selection is not validated until the
  thread starts.
- `project` must name a registered project. An absolute folder that is not registered fails with
  `No project is registered at ...`. Register it with `t3 project add`.
- `returns` installs an output schema and the `t3_submit_output` tool. The agent gets two correction
  prompts; after that the step fails. `value` is the decoded result. The structured result is what
  the next step receives, not the raw transcript.
- A turn that dies is retried once on a fresh thread (or the same continued thread). A timeout or
  manual stop does not auto-retry. An agent that ran and gave up or timed out pauses the run for a
  person; an agent that could not start retries like a failed step.
- `quiet` handles agents that wait across turns before submitting, for example while watching CI.

## Monitoring and invocation

CLI:

```sh
t3 workflow start <name> --input '<json>' --key <key>
t3 workflow list [--status paused] [--tag <tag>] [--subject <url-or-id>]
t3 workflow show <run> [--json]
t3 workflow resume <run>
t3 workflow cancel <run> [--reason '<why>']
t3 workflow questions [--kind <kind>]
t3 workflow signal '<json>' --run <run> --wait <name>
t3 workflow signal '<json>' --workflow <name> --channel <channel>
t3 workflow withdraw --run <run> --wait <name>
t3 workflow hooks
t3 workflow store list/set/delete
```

`--key` is idempotent across retries and version bumps: the same key returns the same run.

External agents can use the same operations through the `t3_workflow` MCP tool (`start`, `list`,
`read`, `questions`, `hooks`, `store`, `signal`, `withdraw`, `resume`, `cancel`). In this build the
tool is available to outside clients, not to agents inside threads. The CLI remains the portable
interface.

Runs can also start from triggers: `every`, `daily`, `webhook`, `issues.opened` and
`pullRequests.opened`. A webhook path is secret-bearing and comes from `t3 workflow hooks`.

## Failure and cancellation

- Code-step failures retry on the default schedule, then stay paused.
- Agent failures pause for a person; `agent.try` lets the workflow branch instead.
- Cancelling stops active agent turns and cancels invoked children. A cancelled run cannot resume.
- `onEnd` runs once when a run ends or is cancelled; keep it safe to repeat.
- Runs only advance while the server that started them is alive.

## Concurrency and shared state

- `within` pools are shared by every workflow on the server.
- `store.entry`, `store.entries`, `store.transaction` keep durable key-value state. Use
  `entry.update` or a transaction when a write depends on a read.
- Signals sent to a channel before a wait opens are buffered for 7 days by default.
- `ask`, `wait` and `pullRequests.wait` return `Option`; check `Option.isNone` first.

### Delivery workflow investigation (2026-11-28)

The installed `v0.1.14-nightly.20261128.5385` application bundles
`workflowAgent-DIrQnAsH.mjs`. Its `AGENT_OPTIONS` and agent implementation were inspected in the
installed `app.asar`, in addition to the official authoring skill:

- A new `agent` call without `thread` starts a new thread. The runtime may make up to two additional
  turns in that same thread to repair a missing or invalid structured output; it also retries a
  crashed turn once. A workflow cannot configure these internal turns through the agent options.
- The agent primitive returns the structured value and thread reference, not a verified skill-load
  event. Skill use reported in an agent result is therefore not independently verified by that
  return value alone. The provider's actual event access and evidence retention require validation.
- A `within` pool is released when a run pauses or is cancelled. The official skill also warns that
  a paused or cancelled run can overlap with work still finishing. A pool alone is not a durable
  exclusive ownership record for a PR. Any store-based lock must address this overlap and recovery;
  blindly deleting a lock on cancellation is unsafe.
- The documented `pullRequests.act` interface exposes `mergeMethod`, but not an expected head SHA.
  The underlying GitHub provider has an expected-head mutation parameter; that does not establish
  that the workflow primitive exposes it. An exact-head merge needs a separately verified interface.
- `~/.t3/workflows` points to the main checkout on this machine, not every T3 worktree. A workflow
  edited in a separate worktree is not loaded by the running desktop server. Do not replace the
  existing symlink or copy a definition into another checkout without coordinating ownership.

### Verified while building `pr-delivery` (2026-11-28)

- **Synchronous CLI calls deadlock a step.** `execFileSync` blocks the server event loop. A
  `t3 project add` spawned from inside a step calls back into that same server and fails with
  `RunningServerNoReplyError`. CLI mutations that call the server (project registration) must run
  through an asynchronous exec inside the step effect.
- **CircleCI reports legacy commit statuses, not check runs.** On one private repository, the commit
  check-runs endpoint returns an empty list and `/commits/<sha>/status` carries
  `ci/circleci: <job>`. The status description may contain the `circleci run get <run-id>` command;
  the target URL contains the workflow and job ids. Use both for failure evidence.
- **Branch protection is unavailable on free private repositories.** GitHub returns 403 for
  `/branches/<base>/protection...`. The workflow must treat every reported check as required and
  use the PR merge state rather than assuming protections are absent.
- **`gh pr merge --match-head-commit <sha>` exists** and gives the exact-head merge guard the
  workflow primitive does not expose.
- **`onEnd` runs on completed, stopped, skipped and cancelled runs but not on pause.** It is the
  right place to release a store lease; a paused run keeps ownership.
- **Skills are discoverable on disk, but loading is not observable.** Project-local
  `.agents/skills/<name>/SKILL.md` and user-level folders resolve normally. `agent` returns only
  the structured value and thread reference, so a workflow can verify availability but only record
  an agent's loading claim as reported.
- **`Schema.optional`, not `Schema.Optional`.** Optional struct fields decode to `undefined`.
- **Step names are global to the run.** A polling loop needs a distinct name per round and poll;
  reusing `observe` after a retry fails at runtime.

### Verified while building `issue-decompose` (2026-11-29)

- **Importing a workflow entry file duplicates its definitions.** A probe file that imported
  `issue-assess-v7.ts` failed to load with `issue-assess@7 is defined twice`. The loader imports each
  entry with a cache-busting query; a relative import from another entry therefore executes the
  definition a second time.
- **A shared definition module works.** Moving the body and the `workflow(...)` call into a subfolder
  helper (`issue-assess/definition.ts`) and importing it from two entry files registered each
  definition once, because Node caches the helper module for the process. This is the supported way
  to hand the same definition to `invoke`.
- **`invoke` takes the definition object, never the name.** Passing a string throws with an explicit
  message. Caller and callee can live in different files when the callee is imported from a shared
  helper.
- **Invoke keys are global, not per parent run.** A key such as `.../assess/<baseSha>` is refused on
  a later parent run with "started by something else under this key". Scope the key to the caller
  run (`.../assess/<run.id>`) so replay reuses the child and a new parent run starts its own.
- **A parent run can make a child assessor see `already-in-progress`.** `issue-assess` counts active
  runs with the same subject; the decomposer's own run matched. `issue-assess` v8 excludes
  `issue-assess` and `issue-decompose` runs from that check. Analysis workflows are not
  implementation work.
- **GitHub native relationships are available** on this account: GraphQL exposes `addSubIssue`,
  `addBlockedBy`, `subIssues`, `blockedBy` and `blocking`. The context for #143 already had a closed
  sub-issue and six blocked-by edges, so the mutations were verified against a real hierarchy shape.

### Verified while centralizing model configuration (2026-11-30)

- `opencode models` is the authoritative list of model ids for the installed OpenCode. Command Code
  models are exposed as `commandcode/<catalog-id>` (for example
  `commandcode/deepseek/deepseek-v4.1-flash`); an OpenAI model is `openai/gpt-6.2-sol` and still uses
  the `opencode` T3 runtime instance.
- A workflow can import a plain TypeScript helper that only uses Node built-ins. Keeping the model
  resolver free of `Schema`, `Effect` and `T3` lets the same code be unit-tested with `node --test`
  without a T3 runtime.
- Resolve models inside one named `step` and use its result for every agent call in that run. The
  step result is journaled, so replay preserves the resolved models even if the personal config file
  changes. A payload override passed to a child `invoke` is an explicit invocation override and wins
  over the child's own workflow-specific configuration.
- Adding a `models` step to an existing version is safe only when that version has no unfinished
  run. A paused run created before the step would resolve the config on resume. Check
  `t3 workflow list --status running`, `--status paused` and `--status waiting` first; completed and
  cancelled runs cannot resume.
- The personal config is outside the repository (`~/.config/t3-workflows/models.json`). The loader
  watches only `~/.t3/workflows`; a live probe placed in the main checkout can import a helper from a
  feature worktree by absolute path, which validates the resolver without copying definitions.
- The live probe completed on `opencode` with `commandcode/deepseek/deepseek-v4.1-flash`; an explicit
  payload override selected `commandcode/deepseek/deepseek-v4.1-flash-fast`.
- `agent.try` returns `outcome: "done"` on success and `"failed"` on failure. For an invalid model
  id, its reason is generic (`the agent's turn was cut short: failed`); the detailed
  `Model unavailable: <id>` is only on the thread record. Treating a cut-short turn as a bounded
  availability failure is therefore the practical recovery signal; output-schema failures
  (`result did not fit`, `did not return a result`) and timeouts (`turn was stopped`) are not
  classified as availability failures.
- Each fallback attempt needs its own primitive name (`<name>-fallback-<n>`); reusing the primary
  name would replay the primary's journal entry instead of starting a new turn.
- A mutating correction can be retried only after checking the worktree. `attemptDiff` after the
  failure distinguishes a clean session from one that left changes or moved HEAD; the latter blocks
  with `fallback-blocked` rather than retrying blindly.
- Live fallback probe `f4d5a85b855ecd6a3daaf29fe2e49c46` tried an invalid primary, then
  `commandcode/deepseek/deepseek-v4.1-flash`, and completed. The identical-fallback probe
  `59a12b6545370a8080717640ac6fc626` made exactly two attempts and stopped.

### Verified while composing the lifecycle (2026-12-02/03)

- **Definition files are evaluated in file-name order, and `(name, version)` must be
  unique across entries.** A definition module imported by two entries is executed
  once and cached by whichever entry loads first; the second entry executes it again
  and the loader reports `X@N is defined twice, in a.ts and b.ts`. A composing
  workflow's entry file must therefore sort after every child entry whose definition
  module it imports. `workflows/zz-issue-delivery.ts` exists for this reason; the
  file name is not the workflow name.
- **A missing routing label was an assessment input.** `issue-assess` v9 answered
  `needs-triage` for an unlabelled issue before reading evidence, which made any
  triage workflow circular. Version 10 keeps 7–9 unchanged and reads the evidence
  with a missing label treated as routing information only.
- **A composing parent blocks its own children.** `issue-triage` and
  `issue-implement` counted an active parent run on the same subject as in-flight
  implementation work. Both now accept `ignoreRuns`, the exclusion `issue-assess`
  already had, and a composer must pass its run id and forward it further.
- **A review can reject a green pull request with a real defect.** A native
  `pr-review` run on a passing PR produced two blocking findings (a host-timezone
  parse and a native `TypeError` escaping before an exact-message guard) with
  concrete file and line evidence.
- **A correction from review runs before the first CI observation.** The
  `pr-prepare` `review` field is the evidence for that round; the attempt record's
  `before` observation is therefore nullable, and a run that changes nothing blocks
  with `review-findings-unaddressed` instead of reporting ready.
- **`pr-merge` refuses a superseded head through `expectedHead`**, returning
  `blocked` with `["head-changed"]` and leaving the PR open. This is the boundary
  that makes an approval bound to a commit, not to a pull request.
- **`Schema.NullOr` is required for an optional observation field.** A nullable
  field written as `Schema.Struct` pauses the run when the stored value has `null`.
- **An isolated second server is a valid runtime harness.** `t3 serve --base-dir
  <tmp> --port <port>` with `T3CODE_WORKFLOWS` pointing at a checkout runs, stores
  and journals independently of the user's desktop server. Provider settings and
  the `opencode` instance had to be copied into that base directory; a fresh home
  reports `Provider instance "opencode" is disabled for project`.
- **`t3 project add` needs `--base-dir` after the subcommand** when driving an
  isolated server, and a workflow that registers a project resolves the CLI from
  `T3_BIN` first.

## Repository-specific decisions

- `~/.t3/workflows` is a **directory symlink** to `workflows/`. T3 watches that path, so new files are
discovered with no copy or sync process. In-place edits to an already loaded body are not reliable;
see the reload caveat below.
- A per-file symlink is not sufficient: the workflow runtime watches the default directory, not the
  symlink targets. Editing a linked file was tested and produced no watcher event, so T3 kept the
  previous body. Replacing the default directory with a symlink makes the watched directory the
  repository itself.
- T3 must be restarted once after creating or changing the directory symlink so its watcher binds to
  the new target. Later *new* files need no restart; an in-place edit of a loaded body usually does.
- **Reload caveat observed on 2026-11-28 (build `0.1.14-nightly.20261128.5385`).** Editing a file
  in place did not replace the running body, and deleting it did not remove the definition while the
  server kept its last good version (observed by editing a file from version 3 to 4 and still seeing
  `issue-assess@3` runs). The loader itself compares the **full file content** (`seen`), not mtime,
  and reloads every changed file in one pass — but the reload is event-driven and the folder watcher
  did not emit a change event through the `~/.t3/workflows` symlink. Adding or removing any file
  triggers a reload that then re-reads edited files. Do not assume an in-place edit was loaded just
  because the file on disk is correct.
- **Changing an imported helper needs a new module URL.** The reload re-imports the changed entry
  file, but a helper it already imported resolves from Node's module cache. The reload then fails
  with "The requested module … does not provide an export named …" and the last good workflow stays
  active. Give the helper a new path (this repository versions helpers such as
  `decompose-core-v2.ts`) or restart the server. Adding a `.txt` file triggers the folder scan; adding
  a throwaway definition also works.
- `T3CODE_WORKFLOWS` is not used for the desktop app. A Finder-launched app does not inherit shell
  environment, and the variable replaces the default folder rather than extending it.
- Model selection is centralized in `workflows/models/config.ts`. Each workflow resolves its roles in a
  journaled `models` step from `~/.config/t3-workflows/models.json`; a per-run payload override wins,
  then a workflow-specific entry, then the shared `primary` or `strong` profile. No workflow logic
  branches on a provider. Configured fallbacks are finite and are attempted only for provider
  availability failures.
- Read-only workflows use `interactionMode: "plan"` plus an explicit brief. Plan mode is an
  interaction contract, not a sandbox; do not run untrusted workflows with write-capable modes.

### Versioning and async I/O while correcting `pr-delivery` (2026-11-28)

- **Two versions can be loaded from two files.** During the v1→v2 correction,
  `workflow("pr-delivery", { version: 1 }, …)` and `version: 2` coexisted; the CLI selected the
  highest version while the unfinished v1 run kept its journal. The v1 run later ended blocked and
  v1 was retired; version 2 remains under the canonical `pr-delivery.ts` name.
- **`Effect.tryPromise` accepts an async function and works inside a step.** It was used to await
  subprocesses without blocking the server. A `step` whose promise rejects pauses the run; expected
  failures are returned as data instead.
- **Asynchronous CLI calls avoid the self-call deadlock.** `t3 project add` from a workflow step
  calls back into the same server. Running it with `execFileSync` times out with
  `RunningServerNoReplyError`; awaited `execFile` works and the step returns
  `{ registered: true }`.
- **A v2 schema can be changed after its runs end, but not while one is unfinished.** Completed v2
  runs do not prevent editing the same `(name, version)`; an active one does.

### Verified while building `issue-implement` (2026-12-01)

- **`Schema.Struct` has no `.extend`.** A step's return schema that starts from another struct must
  be declared in full; `OsSchema.extend({...})` fails at runtime with
  `OsSchema.extend is not a function` and pauses the run.
- **An in-place edit of a definition body is not loaded by the running server.** A run started after
  copying the corrected file still reported the old failure until the server was restarted. Copying
  the folder is not enough; the `~/.t3/workflows` watcher must observe the change, or the server must
  restart. This confirms the reload caveat recorded above.
- **`agent` results are journaled per step, so a partial real run is diagnostic.** A run that stopped
  at `verification-unavailable` still returned the assessment, plan, validated/rejected plan revision
  and group records, which is enough to prove the deterministic gates fired.
- **A child workflow invoked with a payload field it does not declare is silently dropped.** The
  `ignoreRuns` field had to be added to `issue-assess`'s payload schema before the parent's exclusion
  reached the child; the workflow then correctly returned `needs-info` instead of
  `already-in-progress`.
- **`gh pr create` needs a branch with commits ahead of base.** A draft PR must be created only after
  the first commit; `issue-implement` creates it lazily at the first RED push.
- **Provider availability is reported per project.** An agent can fail with
  `Provider instance "opencode" is disabled for project …` even when the provider is enabled
  globally; `isAvailabilityFailure` classifies it correctly, but a fresh T3 home without the user's
  provider settings reproduces it.
- **A recreated worktree does not restore the branch.** An agent worktree created from the base
  commit is empty of earlier commits, so durable state can say a group is verified while the branch
  it runs on does not contain that work. `issue-implement` now proves every recorded RED and GREEN
  commit is an ancestor of the head before trusting a group, and replays stale groups. A live run
  delivered a "ready" pull request whose branch held one remediation commit as a result; that
  evidence is no longer counted as a TDD cycle.
- **Two copies of a shared key normalize differently.** `issue-decompose` and the new workflow each
  defined `issueLeaseKey`. One stripped a trailing `.git` and the other did not, so
  `owner/repo.git` and `owner/repo` produced different lease keys for the same issue. The key is now
  imported from one module and normalization strips `.git` once.
- **A helper called but not imported fails only when that branch runs.** `validateReplan` was called
  in the replan step but never imported; the first run that reached replanning paused with
  `validateReplan is not defined`. Static tests over `plan-core.ts` could not see it because the
  definition file is never executed by `node --test`. A source-level guard in the test suite now
  checks that every `plan-core` helper called by `definition.ts` appears in its import list.
- **`node --test` reports a thrown setup error as `error: "<message>"`.** The failure extractor did
  not match that shape, so the only captured failure was the generic `test failed` tail. A
  `Cannot find module` failure was therefore indistinguishable from a real assertion failure, and a
  test that never executed its assertion was accepted as RED evidence. The extractor now captures
  the `error:` line, and `looksLikeSetupFailure` classifies module-resolution, import and syntax
  errors so they cannot count as behavioral RED.
- **A new module makes the first RED ambiguous.** A test that imports a module the issue has not
  created yet fails with `ERR_MODULE_NOT_FOUND` before any assertion runs. That is a setup failure,
  not RED evidence, so the workflow rejects it and the tests session must either create the module
  shell or use a dynamic import so the assertion itself runs and fails.
- **Step results are truncated in the CLI and the journal.** `t3 workflow show --json` and the
  `workflow_steps.result_json` column both cap a step result at about 8000 characters, so a large
  structured result (a verification record with per-criterion evidence) is not fully recoverable
  from the journal. Read the durable `workflow_store` state and the final result instead.

### Command timeout in a step (2026-12-01)

- A `ci-wait-<label>-<n>` sleep and a subsequent CI observation step kept their own journal entries,
  so a long RED/GREEN loop produces many `ci-*` and `sleep` steps. The names include the group id,
  the attempt and the poll, which keeps them unique as the runtime requires.

### Provider-neutral checks in the `pr-delivery` family (2026-11-28)

- GitHub check runs expose `app.slug` (`github-actions`, `circleci`) and `details_url`; commit
  statuses expose `context`, `target_url`, `state` and `updated_at`. Both normalize to the same
  `{ name, bucket, provider, executionCommit, viaMerge, stale }` model.
- GitHub Actions `pull_request` workflows may run on the synthetic merge commit. Read it from
  `GET /repos/{owner}/{repo}/git/ref/pull/{number}/merge`; accept its checks only when
  `parents[1]` is the PR head. If `parents[0]` is not the current base tip, mark them stale.
- GitHub Actions failure logs: `gh run view <run-id> --repo <repo> --log-failed`. Retry:
  `gh run rerun <run-id> --repo <repo> --failed`. Run/job ids come from the check `details_url`
  (`/actions/runs/<run-id>/job/<job-id>`).
- CircleCI still reports legacy commit statuses on some repositories; its status description can
  contain the `circleci run get <run-id>` command, and the target URL contains workflow and job ids.
- A provider with no log or retry identifier is reported as an explicit limitation, not as a
  successful retry.

### OpenCode tool execution in workflow threads (2026-11-28)

- With `runtimeMode: "auto"`, a fresh `interactionMode: "plan"` thread generated text and shell tool
  calls immediately (`firstToken` within ~2 s, ~21k input tokens), but the `shell` calls remained
  `executed: false` for the full 15-minute agent timeout. A `skill` tool call in another workflow
  thread did execute, so model generation and the provider session were alive.
- Re-running the same issue with `runtimeMode: "full-access"` executed the first `shell` call within
  a second. DeepSeek completed the assessment in 103 s; GPT-6.2 Sol (through the OpenCode provider)
  completed in 74 s.
- `auto` is therefore not sufficient for workflows whose read-only investigation requires shell
  tools in this installed build. Use `full-access` with plan mode plus an explicit read-only brief,
  or avoid shell in the brief and rely on read-only tools.
- The `codex` provider instance is enabled in settings but a `gpt-6.2-sol` assessment turn failed
  before producing a session; GPT-6.2 Sol High via `opencode` succeeded.
