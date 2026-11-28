// codebase-analysis — read-only two-model codebase investigation.
//
// explore  (DeepSeek via OpenCode) collects files + evidence
// analyze  (GPT via Codex)         checks the evidence and writes an assessment
// report   (deterministic step)     assembles the final structured report
//
// Start it with:
//   t3 workflow start codebase-analysis \
//     --input '{"project":"<path or project id>","question":"<technical question>"}' \
//     --key "codebase-analysis/<slug>"
//
// Both agents run in plan mode and are told not to change any file.

const { workflow, step, agent, title, tags } = T3;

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
  verdict: Schema.String,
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
  workflow: Schema.String,
  project: Schema.String,
  question: Schema.String,
  exploration: Explore,
  assessment: Assessment,
  answer: Schema.String,
});

const DEEPSEEK = {
  instanceId: "opencode",
  model: "opencode-go/deepseek-v4.1-flash",
};

const GPT = {
  instanceId: "codex",
  model: "gpt-6.1-sol",
  options: [{ id: "reasoningEffort", value: "high" }],
};

const READ_ONLY =
  "Work in read-only mode. Do not create, edit, move or delete any file, and do not run commands that change the repository. Search and read only.";

export default workflow(
  "codebase-analysis",
  {
    version: 1,
    payload: Schema.Struct({
      project: Schema.String,
      question: Schema.String,
    }),
    returns: Report,
  },
  Effect.fn(function* (payload) {
    yield* title(`Analyze: ${payload.question}`);
    yield* tags(["codebase-analysis"]);

    const exploration = yield* agent("explore", {
      project: payload.project,
      model: DEEPSEEK,
      interactionMode: "plan",
      timeout: "20 minutes",
      title: `Explore: ${payload.question}`,
      brief: [
        "You are the EXPLORE step of a read-only codebase analysis workflow.",
        "",
        `Project folder: ${payload.project}`,
        `Technical question: ${payload.question}`,
        "",
        READ_ONLY,
        "",
        "Your job:",
        "1. Locate the code that matters for the question (entry points, core modules, tests, configuration).",
        "2. Read enough of it to explain how it actually works, not how it is named.",
        "3. Collect concrete evidence: file path, line range and a short quote for every claim.",
        "4. Note what you could not determine or what looked contradictory.",
        "",
        "Return the structured result:",
        "- summary: a precise paragraph answering what the code does today.",
        "- files: the relevant files and why each one matters.",
        "- evidence: claim + path + line range + short quote.",
        "- uncertainties: open points or contradictions the analyst must check.",
        "",
        "Prefer a handful of well-evidenced facts over a broad survey.",
      ].join("\n"),
      returns: Explore,
    });

    const assessment = yield* agent("analyze", {
      project: payload.project,
      model: GPT,
      interactionMode: "plan",
      timeout: "20 minutes",
      title: `Analyze: ${payload.question}`,
      brief: [
        "You are the ANALYZE step of a read-only codebase analysis workflow.",
        "Another agent explored the repository first. Treat its findings as hypotheses, not truth.",
        "",
        `Project folder: ${payload.project}`,
        `Technical question: ${payload.question}`,
        "",
        READ_ONLY,
        "",
        "Exploration findings (JSON):",
        JSON.stringify(exploration.value, null, 2),
        "",
        "Your job:",
        "1. Verify the evidence that matters by reading the same code yourself; inspect other files when it helps.",
        "2. Flag claims that the code contradicts or that cannot be supported.",
        "3. Give an independent technical assessment that answers the question.",
        "4. List concrete risks and recommendations grounded in the code.",
        "",
        "Return the structured result:",
        "- verdict: the direct technical answer.",
        "- confidence: low, medium or high, based on how much you could verify.",
        "- reasoning: the steps that support the verdict.",
        "- verified: each material claim with confirmed, contradicted or unverified plus a note.",
        "- risks: concrete failure modes or trade-offs.",
        "- recommendations: actions a maintainer should take next.",
        "- additionalFiles: files you inspected that the explore step missed.",
        "",
        "Do not invent line numbers or behaviour you did not read.",
      ].join("\n"),
      returns: Assessment,
    });

    const report = yield* step(
      "report",
      { returns: Report },
      Effect.succeed({
        workflow: "codebase-analysis",
        project: payload.project,
        question: payload.question,
        exploration: exploration.value,
        assessment: assessment.value,
        answer: assessment.value.verdict,
      }),
    );

    return report;
  }),
);
