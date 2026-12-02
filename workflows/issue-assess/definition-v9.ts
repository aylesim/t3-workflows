// Version 9 has its own entry path so the loader can register a new
// (name, version) without redefining version 8. The body and schemas live in
// ./definition.ts, which is also the compatibility definition for versions 7
// and 8.
export { bodyFor, Payload, ResultSchema } from "./definition.ts";
export type { ReadinessRules } from "./definition.ts";
