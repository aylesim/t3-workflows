// issue-assess version 9 is the canonical current definition. It shares the
// corrected body with version 8 and exists at a fresh module path so a running
// T3 server can load the corrected readiness rules without a restart.
import { bodyFor, Payload, ResultSchema } from "./issue-assess/definition-v9.ts";

const { workflow } = T3;

export const assessWorkflowV9 = workflow(
  "issue-assess",
  { version: 9, payload: Payload, returns: ResultSchema },
  bodyFor(true, "current"),
);

export default assessWorkflowV9;
