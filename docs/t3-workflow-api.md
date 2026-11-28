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
  `provider/model` slug, for example `opencode-go/deepseek-v4.1-flash`). Options are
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

## Repository-specific decisions

- `~/.t3/workflows` is a **directory symlink** to `workflows/`. T3 watches that path, so edits and
  new files in the repository are hot-reloaded with no copy or sync process.
- A per-file symlink is not sufficient: the workflow runtime watches the default directory, not the
  symlink targets. Editing a linked file was tested and produced no watcher event, so T3 kept the
  previous body. Replacing the default directory with a symlink makes the watched directory the
  repository itself.
- T3 must be restarted once after creating or changing the directory symlink so its watcher binds to
  the new target. Later edits need no restart.
- `T3CODE_WORKFLOWS` is not used for the desktop app. A Finder-launched app does not inherit shell
  environment, and the variable replaces the default folder rather than extending it.
- Model defaults are plain data at the top of each workflow and can be overridden per run through
  the payload. No workflow logic branches on a provider.
- Read-only workflows use `interactionMode: "plan"` plus an explicit brief. Plan mode is an
  interaction contract, not a sandbox; do not run untrusted workflows with write-capable modes.
