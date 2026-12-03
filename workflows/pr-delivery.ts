// pr-prepare v1, pr-merge v1 and pr-delivery v4 entry point.
//
// The bodies live in ./pr-delivery/definition.ts so another workflow can import
// those same definition objects for `invoke`. Importing this top-level entry from
// a definition would register every version a second time.
export { default, prepareWorkflow, mergeWorkflow, deliveryWorkflow } from "./pr-delivery/definition.ts";
