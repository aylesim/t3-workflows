// codebase-analysis — a read-only, two-model investigation of a codebase.
//
//   explore  primary profile reads the repository and collects evidence
//   analyze  strong profile  verifies that evidence and answers the question
//   report   plain code      assembles the typed result
//
// Start a run:
//   t3 workflow start codebase-analysis \
//     --input '{"project":"/absolute/path/to/repo","question":"..."}' \
//     --key "codebase-analysis/my-question"
//
// `project` is a registered T3 project id or the absolute folder of one.
// Model selection is data, not workflow logic: `explore` uses the shared
// primary profile, `analyze` uses the shared strong profile, and either can be
// overridden per run with `models.explore` / `models.analyze`.
//
// Both agents run with interactionMode "plan" and are told to stay read-only.
// Their results are structured, so the analyze step receives facts rather than
// a transcript, and the final report is checked against a schema.

import { modelEntrySchema, modelSchema, resolveWorkflowModels } from "./models/config.ts";
import { agentWithFallback } from "./models/agent.ts";

const { workflow, step, agent, title, tags } = T3;

const Model = modelSchema();
const ModelEntry = modelEntrySchema();

const Payload = Schema.Struct({
  project: Schema.String,
  question: Schema.String,
  models: Schema.optional(
    Schema.Struct({
      explore: Schema.optional(Model),
      analyze: Schema.optional(Model),
    }),
  ),
});

const Explore = Schema.Struct({
  summary: Schema.String,
  files: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      reason: Schema.String,
    }),
  ),
  evidence: Schema.Array(
    Schema.Struct({
      claim: Schema.String,
      path: Schema.String,
      lines: Schema.optional(Schema.String),
      quote: Schema.optional(Schema.String),
    }),
  ),
  uncertainties: Schema.Array(Schema.String),
});

const Assessment = Schema.Struct({
  answer: Schema.String,
  confidence: Schema.Literals(["low", "medium", "high"]),
  reasoning: Schema.Array(Schema.String),
  verified: Schema.Array(
    Schema.Struct({
      claim: Schema.String,
      status: Schema.Literals(["confirmed", "contradicted", "unverified"]),
      note: Schema.String,
    }),
  ),
  risks: Schema.Array(Schema.String),
  recommendations: Schema.Array(Schema.String),
  additionalFiles: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      note: Schema.String,
    }),
  ),
});

const Report = Schema.Struct({
  project: Schema.String,
  question: Schema.String,
  exploration: Explore,
  assessment: Assessment,
  models: Schema.Array(ModelEntry),
});

const READ_ONLY =
  "Work in read-only mode. Do not create, edit, move or delete any file, and do not run commands that change the repository. Search and read only.";

export default workflow(
  "codebase-analysis",
  {
    version: 1,
    payload: Payload,
    returns: Report,
  },
  Effect.fn(function* (payload) {
    yield* title(`Analyze: ${payload.question}`);
    yield* tags(["codebase-analysis"]);

    const models = yield* step("models", {
      returns: Schema.Struct({ explore: Model, analyze: Model }),
    }, Effect.try({
      try: () => resolveWorkflowModels({
        workflow: "codebase-analysis",
        overrides: payload.models,
      }),
      catch: (error) => String(error),
    }));

    const exploration = yield* agentWithFallback({
      agent,
      name: "explore",
      role: "explore",
      model: models.explore,
      options: {
        project: payload.project,
        interactionMode: "plan",
        timeout: "20 minutes",
        title: `Explore: ${payload.question}`,
        brief: [
          "You are the EXPLORE step of a read-only codebase analysis workflow.",
          "",
          `Project: ${payload.project}`,
          `Question: ${payload.question}`,
          "",
          READ_ONLY,
          "",
          "Your job:",
          "1. Locate the code that matters for the question: entry points, core modules, tests, configuration.",
          "2. Read enough of it to explain how it actually works, not how it is named.",
          "3. Collect concrete evidence for every important claim: path, line range, short quote.",
          "4. Record what you could not determine and anything that looked contradictory.",
          "",
          "Return the structured result:",
          "- summary: a precise paragraph answering what the code does today.",
          "- files: the relevant files and why each one matters.",
          "- evidence: claim + path + line range + short quote.",
          "- uncertainties: open points the analyst must check.",
          "",
          "Prefer a handful of well-evidenced facts over a broad survey.",
        ].join("\n"),
        returns: Explore,
      },
    });
    if (exploration.outcome === "failed") {
      throw new Error(`explore failed after fallbacks: ${exploration.reason}`);
    }

    const assessment = yield* agentWithFallback({
      agent,
      name: "analyze",
      role: "analyze",
      model: models.analyze,
      options: {
        project: payload.project,
        interactionMode: "plan",
        timeout: "20 minutes",
        title: `Analyze: ${payload.question}`,
        brief: [
          "You are the ANALYZE step of a read-only codebase analysis workflow.",
          "Another agent explored the repository first. Treat its findings as hypotheses, not truth.",
          "",
          `Project: ${payload.project}`,
          `Question: ${payload.question}`,
          "",
          READ_ONLY,
          "",
          "Exploration findings (JSON):",
          JSON.stringify(exploration.value, null, 2),
          "",
          "Your job:",
          "1. Verify the claims that matter by reading the same code yourself; inspect other files when it helps.",
          "2. Mark each material claim confirmed, contradicted or unverified, with a short note.",
          "3. Answer the question directly, with reasoning grounded in the code.",
          "4. List concrete risks and recommendations for a maintainer.",
          "5. List files you inspected that the explore step missed.",
          "",
          "Return the structured result. Do not invent line numbers or behaviour you did not read.",
        ].join("\n"),
        returns: Assessment,
      },
    });
    if (assessment.outcome === "failed") {
      throw new Error(`analyze failed after fallbacks: ${assessment.reason}`);
    }

    return yield* step(
      "report",
      { returns: Report },
      Effect.succeed({
        project: payload.project,
        question: payload.question,
        exploration: exploration.value,
        assessment: assessment.value,
        models: [...exploration.attempts, ...assessment.attempts],
      }),
    );
  }),
);
