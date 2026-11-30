// Central agent fallback runner.
//
// A role's resolved model is an ordered list: the primary candidate, then its
// configured fallbacks. Each attempt is a separate T3 agent step with its own
// journal key, so replay reuses the exact attempt that ran. The fallback list is
// finite; an identical fallback is a single bounded retry, never a loop.
//
// Fallbacks are attempted only for provider availability failures: rate limits,
// exhausted quotas, model access/authorization errors and turns that died
// before completing. Output-shape failures, timeouts and ordinary task
// failures do not fall back; the caller decides what they mean.
//
// A mutating caller must pass `beforeFallback`. The helper refuses the next
// attempt when the callback reports that the failed session left changes to
// reconcile. Read-only callers omit it.
//
// This runner starts a fresh T3 session for every attempt. Continued-thread
// turns must stay on `agent.try`: the thread keeps its original model, and a
// later turn may not be self-contained enough to replay on another model.

import {
  modelCandidates,
  type ModelAttempt,
  type ModelCandidate,
  type ModelSpec,
} from "./config.ts";

export type { ModelAttempt };

export type AgentFallbackResult = {
  outcome: "done" | "failed";
  value?: unknown;
  thread?: unknown;
  reason?: string;
  model: ModelCandidate;
  attempts: ModelAttempt[];
  fallbackBlocked?: { detail: string };
};

const UNAVAILABLE_PATTERNS = [
  /rate[\s-]?limit/i,
  /\b429\b/,
  /quota/i,
  /resource[\s_-]?exhausted/i,
  /insufficient[\s_-]?quota/i,
  /model[^.]*unavailable/i,
  /model[^.]*not found/i,
  /no such model/i,
  /unknown model/i,
  /model[^.]*access/i,
  /permission[^.]*model/i,
  /unauthorized/i,
  /forbidden/i,
  /\b401\b/,
  /\b403\b/,
  /overloaded/i,
  /at capacity/i,
  /service unavailable/i,
  /\b50[234]\b/,
  /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT/,
  /could not be started/i,
  /turn was cut short/i,
];

/**
 * True when the agent failure is a provider/model availability failure rather
 * than a task, output-schema or timeout failure. T3 collapses some provider
 * errors into "the agent's turn was cut short", so that reason is treated as a
 * bounded availability failure; it is never retried without a fallback entry.
 */
export function isAvailabilityFailure(reason: string): boolean {
  const text = String(reason ?? "");
  if (/turn was stopped/i.test(text)) return false;
  if (/did not return a result/i.test(text)) return false;
  if (/result did not fit/i.test(text)) return false;
  if (/could not be asked again/i.test(text)) return false;
  return UNAVAILABLE_PATTERNS.some((pattern) => pattern.test(text));
}

export function agentWithFallback(input: {
  agent: any;
  name: string;
  role: string;
  model: ModelSpec;
  options: Record<string, any>;
  beforeFallback?: (failure: {
    reason: string;
    from: ModelCandidate;
    to: ModelCandidate;
    attempt: number;
  }) => any;
}): any {
  return Effect.gen(function* () {
    const candidates = modelCandidates(input.model);
    const attempts: ModelAttempt[] = [];

    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index];
      const stepName = index === 0 ? input.name : `${input.name}-fallback-${index}`;
      const result = yield* input.agent.try(stepName, {
        ...input.options,
        model: candidate,
      });

      if (result.outcome === "failed") {
        const reason = String(result.reason ?? "");
        attempts.push({
          role: input.role,
          instanceId: candidate.instanceId,
          model: candidate.model,
          used: false,
          available: !isAvailabilityFailure(reason),
          reason,
        });

        if (!isAvailabilityFailure(reason)) {
          return { ...result, model: candidate, attempts };
        }
        if (index === candidates.length - 1) {
          return { ...result, model: candidate, attempts };
        }
        if (input.beforeFallback) {
          const check = yield* input.beforeFallback({
            reason,
            from: candidate,
            to: candidates[index + 1],
            attempt: index,
          });
          if (check && check.safe === false) {
            return {
              ...result,
              model: candidate,
              attempts,
              fallbackBlocked: { detail: String(check.detail ?? "changes must be reconciled") },
            };
          }
        }
        continue;
      }

      attempts.push({
        role: input.role,
        instanceId: candidate.instanceId,
        model: candidate.model,
        used: true,
        available: true,
      });
      return { ...result, model: candidate, attempts };
    }

    throw new Error(`agentWithFallback("${input.name}") exhausted its candidates without a result`);
  });
}
