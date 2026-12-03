// issue-triage v1 — the body lives in ./issue-triage/definition.ts so a
// composing workflow can import the same definition object for `invoke`.
// Importing this top-level entry from a definition would register it twice.
export { default, issueTriageWorkflow } from "./issue-triage/definition.ts";
