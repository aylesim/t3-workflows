// issue-assess version 10 entry.
//
// Version 10 is the evidence-only assessment used by `issue-triage`. It reads
// the issue's evidence even when the issue carries no routing label, because a
// missing label is routing information, not an assessment input. It applies no
// label and authorizes nothing; the caller keeps its own eligibility gate.
//
// Versions 7 and 8 live in ./issue-assess/definition.ts; version 9 keeps its
// original body in ./issue-assess/definition-v9.ts.
import { assessWorkflowV10 } from "./issue-assess/definition.ts";

export default assessWorkflowV10;
export { assessWorkflowV10 };
