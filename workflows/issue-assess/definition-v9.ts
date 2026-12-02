// issue-assess version 9 — the canonical current definition.
//
// The body and schemas live in ./definition.ts, which also registers versions 7
// and 8. Registering v9 from a subfolder module keeps it importable for `invoke`
// without a top-level entry file registering it twice.
import { bodyFor, Payload, ResultSchema } from "./definition.ts";

const { workflow } = T3;

export const assessWorkflowV9 = workflow(
  "issue-assess",
  { version: 9, payload: Payload, returns: ResultSchema },
  bodyFor(true, "current"),
);

export default assessWorkflowV9;
