// issue-assess version 9 entry.
//
// Version 9 is registered from ./issue-assess/definition-v9.ts so a composing
// workflow can import the same definition object without a top-level entry file
// registering it twice. Versions 7 and 8 remain in ./issue-assess/definition.ts.
export { default, assessWorkflowV9 } from "./issue-assess/definition-v9.ts";
