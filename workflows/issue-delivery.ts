// issue-delivery v1 — the body lives in ./issue-delivery/definition.ts so a
// composing workflow can import the same definition object for `invoke`.
// Importing this top-level entry from a definition would register it twice.
export { default, issueDeliveryWorkflow } from "./issue-delivery/definition.ts";
