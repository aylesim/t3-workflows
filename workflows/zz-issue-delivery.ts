// issue-delivery entry point.
//
// The file name is not the workflow name. It sorts AFTER every workflow this one
// composes on purpose: T3 evaluates definition files in name order, and a
// definition module that a composer executes first is executed again by the
// child's own entry, which the loader then refuses as "defined twice". Letting
// the children load first makes the composer's imports cache hits.
export { default, issueDeliveryWorkflow } from "./issue-delivery/definition.ts";
