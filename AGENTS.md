# Agent instructions

This repository holds reusable T3 Code workflows. Read `docs/t3-workflow-api.md` before changing a
workflow, and check the installed T3 build when the API is unclear.

## Rules

- Workflows are programs, not prompt templates. Keep the procedure in code and the model policy in
  the shared `primary`/`strong` profiles.
- One file per workflow under `workflows/`. Reuse T3 primitives; do not add an orchestration layer.
- Never import from `effect`. `T3`, `Effect`, `Schema`, `Option`, `Duration` and `Schedule` are
  globals; take every `T3` name the file uses.
- Only erasable TypeScript. No `enum`, `namespace` or parameter properties.
- Keep the body replay-safe: no side effects, clock reads or randomness between primitives. Put them
  inside `step` or `onEnd`.
- Primitive names are journal keys. They must be unique within a run; loops need distinct names.
- Bump `version` when changing a body that has unfinished runs, and keep the old version until those
  runs end.
- Accept the target project as payload, never hardcode a repository or folder. Model ids belong in
  `~/.config/t3-workflows/models.json`, never in a workflow body. Resolve models through
  `workflows/models/config.ts` and start fresh agent sessions through `workflows/models/agent.ts` so
  configured fallbacks and attempt recording apply.
- Analysis workflows are read-only: `interactionMode: "plan"`, an explicit read-only brief, and no
  write steps.
- Add a workflow only for a concrete need. Do not pre-build the future workflows listed in the
  README.

## Development

`~/.t3/workflows` is a directory symlink to `workflows/` on the development machine. Edit files here
and T3 hot-reloads them; do not add per-file symlinks, copies, or a sync script. If the symlink is
missing, follow the one-time setup in `README.md`.

```sh
t3 workflow start <name> --input '<json>' --key "<name>/<unique-slug>"
t3 workflow show <run>
```

Use a new key for a new test run; never reuse another person's run key. Do not cancel runs you did
not start. Validation means an actual run reaching `completed` with a result that matches its
schema.

## Documentation

Keep `README.md` and `docs/t3-workflow-api.md` consistent with the installed build. Record
version-specific findings instead of relying on memory.
