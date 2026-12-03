// issue-decompose v2 — published from ./issue-decompose/definition.ts.
//
// The body lives in the subfolder so another workflow can import the same
// definition object for `invoke`. Importing a top-level entry file would
// register its definitions twice.
export { default } from "./issue-decompose/definition.ts";
