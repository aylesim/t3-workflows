// issue-assess versions 7 and 8 share this body. Version 8 ignores analysis
// runs when deciding whether another run already covers the issue, so a
// decomposition can invoke it without a false already-in-progress result.
export { default } from "./issue-assess/definition.ts";
export * from "./issue-assess/definition.ts";
