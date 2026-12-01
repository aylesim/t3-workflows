// issue-assess version 9 is the canonical current definition. It shares the
// corrected body with version 8 and exists at a fresh module path so a running
// T3 server can load the corrected readiness rules without a restart.
export { default } from "./issue-assess/definition-v9.ts";
export * from "./issue-assess/definition-v9.ts";
