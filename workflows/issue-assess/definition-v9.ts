// Version 9 has its own entry path so a running server can load a new
// definition without a restart. The body and schemas live in ./definition.ts,
// which is also the compatibility definition for versions 7 and 8.
export { bodyFor, Payload, ResultSchema } from "./definition.ts";
export type { ReadinessRules } from "./definition.ts";
