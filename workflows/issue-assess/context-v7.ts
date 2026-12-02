// Compatibility path for the read-only context gathering first introduced with
// version 7. The implementation moved to ./context-v9.ts so a running server
// can load the corrected pull-request relevance check from a fresh module path.
export * from "./context-v9.ts";
