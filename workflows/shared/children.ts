// Pinned child definitions for `issue-delivery`.
//
// A composition imports the *definition object*, never the workflow name, and
// never a top-level entry file: importing an entry file registers its
// definitions a second time. `issue-decompose`'s body lives in its subfolder for
// exactly this reason.
//
// This module is the single place that knows which paths the lifecycle composes.
// Worker-owned definitions are imported here by the coordinator so no other file
// needs to know their locations.

import { assessWorkflowV9 } from "../issue-assess/definition-v9.ts";
import { decomposeWorkflow } from "../issue-decompose/definition.ts";
import { implementationWorkflow } from "../issue-implement/definition.ts";
import { mergeWorkflow, prepareWorkflow } from "../pr-delivery/definition.ts";
import { prReviewWorkflow } from "../pr-review/definition.ts";
import { issueTriageWorkflow } from "../issue-triage/definition.ts";

export { assessWorkflowV9, decomposeWorkflow, implementationWorkflow, mergeWorkflow, prepareWorkflow };
export { issueTriageWorkflow, prReviewWorkflow };
