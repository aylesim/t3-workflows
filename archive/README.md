# Archive

`codebase-analysis.prototype.ts` is the pre-repository version of the workflow, kept verbatim so no
existing definition is lost. It defines `codebase-analysis` version 1, the same name and version as
the maintained definition in `workflows/`.

This folder is deliberately outside `workflows/`, so T3 does not load it. Do not copy it back unless
the active definition is removed or versioned first; two definitions with the same name and version
are a load error.
