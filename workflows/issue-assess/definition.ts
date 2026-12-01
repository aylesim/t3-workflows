// Compatibility definition for versions 7 and 8. The body lives in
// ./definition-v9.ts so the current version can be loaded from a fresh module
// path after a helper change; this module keeps the versions that
// issue-implement and issue-decompose invoke.
import { bodyFor, Payload, ResultSchema } from "./definition-v9.ts";

const { workflow } = T3;

export const assessWorkflowV7 = workflow(
  "issue-assess",
  { version: 7, payload: Payload, returns: ResultSchema },
  bodyFor(false, "legacy"),
);

export const assessWorkflowV8 = workflow(
  "issue-assess",
  { version: 8, payload: Payload, returns: ResultSchema },
  bodyFor(true, "current"),
);

export const assessWorkflows = [assessWorkflowV7, assessWorkflowV8];
export default assessWorkflows;
