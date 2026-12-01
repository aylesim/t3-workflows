// Compatibility path for the pure logic first introduced with version 7.
// The implementation moved to ./assess-v9.ts so a running server can load the
// corrected readiness rules from a fresh module path.
export * from "./assess-v9.ts";
