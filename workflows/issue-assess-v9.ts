// issue-assess version 9 is the canonical current definition. It shares the
// corrected body with version 8 and has its own entry so the loader registers a
// new (name, version). A server that cached the pre-correction body still needs
// a restart before it sees the change.
import { bodyFor, Payload, ResultSchema } from "./issue-assess/definition-v9.ts";

const { workflow } = T3;

export const assessWorkflowV9 = workflow(
  "issue-assess",
  { version: 9, payload: Payload, returns: ResultSchema },
  bodyFor(true, "current"),
);

export default assessWorkflowV9;
