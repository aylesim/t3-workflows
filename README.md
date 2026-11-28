# T3 workflows

Executable, repository-agnostic software-engineering workflows for [T3 Code](https://t3.codes).

A workflow here is a TypeScript program the T3 Code server runs durably. The engine owns
transitions, retries, persistence and agent sessions; this repository owns the procedures. There
is no custom workflow engine and no orchestration framework.

## Why

Procedural prompts depend on an agent remembering and following instructions. A workflow moves
that procedure into code: stages are explicit, data between stages is typed, side effects are
journaled, and a failed stage pauses the run instead of losing the work before it.

## Architecture

- **T3 Workflow Engine** executes the procedure and journals every completed step. Restarts replay
  to the last checkpoint.
- **Deterministic steps** do work that needs no model: assembling reports, checking results,
  Git operations.
- **Agent steps** run in ordinary T3 threads. Each step receives a self-contained brief and can
  return data checked against a schema.
- **Model selection is data.** A workflow asks for `{ instanceId, model, options? }`; it does not
  embed provider policy. Callers can override models per run.
- **A strategic orchestrator** (outside this repository for now) chooses issues, priorities and
  which workflow to start. Workflows stay independent of any one project.

## Layout

```text
workflows/              T3 workflow definitions (one file per workflow)
  codebase-analysis.ts  read-only DeepSeek -> GPT investigation
  pr-delivery-v2.ts     corrected CircleCI-driven PR delivery (version 2)
  pr-delivery.ts        version 1, retained while its unfinished run exists
  pr-delivery/          pure decision logic and async git integration
archive/                preserved definitions that T3 must not load
docs/
  pr-delivery.md        inputs, procedure, memory, decision policy, limitations
  t3-workflow-api.md    API notes for the installed T3 version
tests/                  Node tests for pure workflow logic
AGENTS.md               rules for agents changing this repository
```

## Requirements

- T3 Code with **Settings → Labs → Workflows** enabled.
- The `t3` CLI (installed by T3 Code).
- Provider instances enabled for the models a workflow uses. The default
  `codebase-analysis` run needs `opencode` (DeepSeek) and `codex` (GPT).
- The target repository registered as a T3 project. Agent steps accept a project id or an
  absolute folder, but a folder must already be registered.

## Integration with T3

T3 watches its workflows folder: `~/.t3/workflows`, or `$T3CODE_HOME/workflows`. This repository
makes that folder a **directory symlink** to `workflows/` here, so the repository is the only source
of truth:

```sh
# only if a real folder already exists
mv ~/.t3/workflows ~/.t3/workflows.pre-repo
ln -s "/absolute/path/to/t3-workflows/workflows" ~/.t3/workflows
```

Restart T3 Code once after creating the link so its watcher binds to the repository. After that,
editing or adding a `.ts` file under `workflows/` is picked up by T3's hot reload. There is no copy,
synchronization script, or background watcher.

If `~/.t3/workflows` already contains definitions, move the files you want to keep into `workflows/`
first. Keep one copy only. A superseded definition can live in `archive/`, which T3 does not load.

### Why this approach

Evaluated against T3 Code `v0.1.14-nightly.20261128.5385`:

- **`T3CODE_WORKFLOWS`** points the server at another folder or single file. It works for a server
  started from a shell, but the macOS desktop app is normally launched by Finder and does not
  inherit the shell environment. Setting it reliably needs `launchctl`/a LaunchAgent and an app
  restart, and it *replaces* the default folder instead of extending it, hiding definitions left
  there. Rejected as extra machine-specific infrastructure.
- **Per-file symlinks** from `~/.t3/workflows` into this repository were tested and rejected. T3
  watches the default directory, not symlink targets: editing the repository file produced no
  watcher event and T3 kept the previous body, confirmed with a title probe.
- **A directory symlink** makes T3 watch the repository's real directory, so normal edits and new
  files are seen immediately. It needs no environment variable, no duplicate files, and no
  synchronization process.

Limitations:

- The link is machine-local. Run the one-time setup on each machine.
- Restart T3 after creating the link so it watches the new target. Later edits need no restart.
- Every workflow that should run in T3 must live under `workflows/`. Files in `archive/` are
  preserved but not loaded.
- If something recreates `~/.t3/workflows` as a real directory, T3 stops seeing this repository
  until the symlink is restored.

### Verification

- **Discovery and hot reload** (2026-11-28): a new file under `workflows/` was started immediately as
  `discovery-probe` (run `6ab3ae5f074e04b486f109586c094511`, completed `ping` with `"pong"`). After
  deleting the file, T3 reported the workflow was no longer registered. A title edit in
  `codebase-analysis.ts` was visible to the next run without re-linking
  (`9d32020bd4a315b4a8ee21286976ba2c`); reverting the title was visible to the following run
  (`ba899860fa12883aa94eb7a1ec029bf9`).
- **Full run**: `7cc9efcbc74738e93b4206146349211e` completed `explore` (DeepSeek), `analyze` (GPT),
  and `report` on the same build.

## `codebase-analysis`

A minimal, read-only workflow that demonstrates communication between two models through native T3
primitives:

1. **explore** — DeepSeek via OpenCode reads the repository and returns structured findings:
   summary, relevant files, evidence (path, line range, quote), uncertainties.
2. **analyze** — GPT via Codex receives those findings as data, treats them as hypotheses, verifies
   the important claims in the same repository, and returns an assessment.
3. **report** — a deterministic step assembles both results into the workflow's typed return value.

Both agent steps use `interactionMode: "plan"` and an explicit read-only brief. The workflow does
not write to the repository.

Start a run with an idempotent key:

```sh
t3 workflow start codebase-analysis \
  --input '{"project":"/absolute/path/to/repo","question":"How does authentication work?"}' \
  --key "codebase-analysis/auth"
```

Starting again with the same key returns the same run. Use a new key for a new question.

Watch it:

```sh
t3 workflow show <run-id>
t3 workflow list
```

The structured result is printed by `t3 workflow show <run-id>` after the run completes.

### Model overrides

Defaults are at the top of the workflow file. Override them per run without changing the body:

```sh
t3 workflow start codebase-analysis \
  --input '{
    "project":"/absolute/path/to/repo",
    "question":"How does authentication work?",
    "models":{
      "explore":{"instanceId":"opencode","model":"opencode-go/deepseek-v4-pro"},
      "analyze":{"instanceId":"codex","model":"gpt-6.1-sol","options":[{"id":"reasoningEffort","value":"high"}]}
    }
  }' \
  --key "codebase-analysis/auth-strong"
```

## `pr-delivery`

Takes an existing pull request to a verified, mergeable state: CircleCI on the exact head,
persistent attempt memory, deterministic progress and stagnation detection, fresh DeepSeek
correction sessions, optional GPT diagnosis, exact-head merge when authorized, and post-merge
finalization. Automatic merging is off by default.

Inputs, the memory structure, merge gates, limitations and a full invocation example are in
[`docs/pr-delivery.md`](docs/pr-delivery.md).

The pure decision logic is tested without the T3 runtime:

```sh
node --test --experimental-strip-types tests/pr-delivery.v2.test.ts tests/pr-delivery.logic.test.ts
```

## Status

Validated on T3 Code `v0.1.14-nightly.20261128.5385` on 2026-11-28: the full workflow run and the
integration checks above both passed. The pre-repository copy of the workflow is preserved at
[`archive/codebase-analysis.prototype.ts`](archive/codebase-analysis.prototype.ts); it is outside
`workflows/`, so T3 does not load it.

T3 workflows are a Labs feature and their API can change. See
[`docs/t3-workflow-api.md`](docs/t3-workflow-api.md) for the API details this repository relies on.

## Not implemented yet

Feature development, bug fixing, architecture review, refactoring and code review workflows. Add
them when a concrete need exists; keep each workflow small and composable.
