// issue-delivery — the lifecycle of exactly one issue, composed from the
// workflows that already own each stage.
//
// It implements nothing, assesses nothing, reviews nothing and merges nothing
// itself: every model turn belongs to a child. Its job is to decide which child
// may run next, to carry evidence between children, and to refuse to report
// delivery without green integrated verification.
//
// The decisions live in ./core.ts and the shared contracts; this file is the
// procedure only. It acquires no lease of its own (the children own theirs), it
// never polls (the children own their durable waits), and it persists
// `DeliveryState` after every stage transition so an interrupted run resumes
// instead of duplicating a pull request.
//
// Two issue-revision conventions meet here, each owned by its producer:
//
//   - an `issue-assess` result carries `<updatedAt>:<sorted labels>` in its own
//     `issueRevision` field, so assessment reuse compares against that;
//   - a `ReviewSnapshot` carries `<number>@<updatedAt>` (see
//     `issueRevisionOf`), so review revalidation compares against that.
//
// DeliveryState records the assessment-style revision, which is the one
// `reconcileStage` needs to notice that the issue moved underneath the run.

import {
  assessWorkflowV9,
  decomposeWorkflow,
  implementationWorkflow,
  issueTriageWorkflow,
  mergeWorkflow,
  prepareWorkflow,
  prReviewWorkflow,
} from "../shared/children.ts";
import {
  childTerminal,
  deliveryKey,
  deliveryMode,
  implementationAccepted,
  type DeliveryState,
} from "../shared/delivery-contract.ts";
import { issueRevisionOf, reviewKey } from "../shared/review-contract.ts";
import { triageAuthorization, triageKey } from "../shared/triage-contract.ts";
import { stateKey as implementationStateKey } from "../issue-implement/plan-core.ts";
import { markerBelongsToIssue, parsePrMarker } from "../issue-implement/ownership.ts";
import { readPullRequest } from "../issue-implement/context.ts";
import { gatherContext } from "../issue-assess/context-v9.ts";
import { ghRun as gh } from "../issue-decompose/github-v2.ts";
import { observe } from "../pr-delivery/engine-ci.ts";
import { modelEntrySchema } from "../models/config.ts";
import { numberInRange } from "../shared/common.ts";
import {
  approvalFromRecord,
  approvalFromResult,
  assessmentEvidence,
  assessmentKey,
  assessmentPlan,
  blockingFindings,
  childRun,
  ciEvidence,
  correctionPlan,
  decompositionPlan,
  deliveryVerdict,
  implementationGate,
  mergePlan,
  requirementsFingerprint,
  resumePlan,
  reviewSnapshot,
  stageUpTo,
  storedTriageIntent,
  triageIntent,
  triageRequirement,
} from "./core.ts";

const { workflow, step, invoke, title, tags, subject, runs, store } = T3;

// ---------------------------------------------------------------------------
// Schemas.
// ---------------------------------------------------------------------------

const ModelEntry = modelEntrySchema();

const LabelMappingSchema = Schema.Struct({
  needsTriage: Schema.optional(Schema.Array(Schema.String)),
  needsInfo: Schema.optional(Schema.Array(Schema.String)),
  readyForAgent: Schema.optional(Schema.Array(Schema.String)),
  readyForHuman: Schema.optional(Schema.Array(Schema.String)),
  wontfix: Schema.optional(Schema.Array(Schema.String)),
  wayfinderPrefix: Schema.optional(Schema.String),
});

const DocsConventions = Schema.Struct({
  instructions: Schema.optional(Schema.Array(Schema.String)),
  context: Schema.optional(Schema.Array(Schema.String)),
  glossary: Schema.optional(Schema.Array(Schema.String)),
  adr: Schema.optional(Schema.Array(Schema.String)),
});

const Verification = Schema.Struct({
  require: Schema.optional(Schema.Array(Schema.String)),
  providers: Schema.optional(
    Schema.Array(Schema.Literals(["github-actions", "circleci", "github-status", "other"])),
  ),
  includeMergeRef: Schema.optional(Schema.Boolean),
  branchProtection: Schema.optional(Schema.Literals(["enforced", "none"])),
  reviewsRequired: Schema.optional(Schema.Boolean),
});

const Payload = Schema.Struct({
  project: Schema.String,
  repository: Schema.String,
  issue: Schema.Number,
  baseBranch: Schema.optional(Schema.String),
  worktree: Schema.optional(Schema.String),
  /** A full `issue-assess` result; reused only for its exact base and revision. */
  assessment: Schema.optional(Schema.Unknown),
  objective: Schema.optional(Schema.String),
  acceptanceCriteria: Schema.optional(Schema.Array(Schema.String)),
  triage: Schema.optional(
    Schema.Struct({
      mode: Schema.optional(Schema.Literals(["auto", "skip", "publish"])),
      createResidualIssue: Schema.optional(Schema.Boolean),
    }),
  ),
  publication: Schema.optional(Schema.Struct({ authorize: Schema.optional(Schema.Boolean) })),
  merge: Schema.optional(
    Schema.Struct({
      authorize: Schema.optional(Schema.Boolean),
      mode: Schema.optional(Schema.Literals(["review-only", "authorized"])),
      method: Schema.optional(Schema.Literals(["merge", "squash", "rebase"])),
      deleteRemoteBranch: Schema.optional(Schema.Boolean),
    }),
  ),
  verification: Schema.optional(Verification),
  labels: Schema.optional(LabelMappingSchema),
  docs: Schema.optional(DocsConventions),
  requirements: Schema.optional(
    Schema.Struct({ acceptanceHeadings: Schema.optional(Schema.Array(Schema.String)) }),
  ),
  budgets: Schema.optional(
    Schema.Struct({
      corrections: Schema.optional(Schema.Number),
      maxMinutes: Schema.optional(Schema.Number),
      reviewMinutes: Schema.optional(Schema.Number),
      implementationMinutes: Schema.optional(Schema.Number),
      ciPollSeconds: Schema.optional(Schema.Number),
      ciTimeoutMinutes: Schema.optional(Schema.Number),
    }),
  ),
  agent: Schema.optional(
    Schema.Struct({
      runtimeMode: Schema.optional(
        Schema.Literals(["full-access", "auto", "auto-accept-edits", "approval-required"]),
      ),
      timeout: Schema.optional(Schema.String),
    }),
  ),
});

const ResidualSchema = Schema.Struct({
  title: Schema.String,
  requirement: Schema.String,
  acceptanceCriteria: Schema.Array(Schema.String),
  evidence: Schema.Array(Schema.String),
  deliveredBy: Schema.Array(Schema.Number),
});

const TriageRecordSchema = Schema.Struct({
  action: Schema.String,
  requirements: Schema.String,
  delivery: Schema.String,
  baseSha: Schema.String,
  issueRevision: Schema.String,
  assessedAt: Schema.String,
  mode: Schema.Literals(["preview", "publish"]),
  residual: Schema.NullOr(ResidualSchema),
});

/** Exactly `DeliveryState`; a dropped field would break resume. */
const DeliveryStateSchema = Schema.Struct({
  issue: Schema.Number,
  repository: Schema.String,
  stage: Schema.Literals([
    "triage",
    "assess",
    "decompose",
    "implement",
    "review",
    "correct",
    "prepare",
    "approve",
    "merge",
    "verify",
    "done",
  ]),
  mode: Schema.Literals(["review-only", "merge"]),
  baseSha: Schema.String,
  issueRevision: Schema.String,
  runId: Schema.String,
  startedAt: Schema.String,
  updatedAt: Schema.String,
  triageRun: Schema.NullOr(Schema.String),
  assessmentRun: Schema.NullOr(Schema.String),
  decompositionRun: Schema.NullOr(Schema.String),
  implementationRun: Schema.NullOr(Schema.String),
  pullRequest: Schema.NullOr(Schema.Number),
  reviewRun: Schema.NullOr(Schema.String),
  reviewedHead: Schema.NullOr(Schema.String),
  reviewOutcome: Schema.NullOr(Schema.String),
  corrections: Schema.Number,
  prepareRun: Schema.NullOr(Schema.String),
  mergeRun: Schema.NullOr(Schema.String),
  blockers: Schema.Array(Schema.String),
});

const StoredAssessmentSchema = Schema.Struct({
  baseSha: Schema.String,
  issueRevision: Schema.String,
  savedAt: Schema.String,
  assessment: Schema.Unknown,
});

/** What the durable records of other workflows say about this issue. */
const RecordsSchema = Schema.Struct({
  delivery: Schema.NullOr(DeliveryStateSchema),
  assessment: Schema.NullOr(StoredAssessmentSchema),
  triage: Schema.NullOr(TriageRecordSchema),
  implementation: Schema.NullOr(
    Schema.Struct({
      runId: Schema.String,
      status: Schema.String,
      pullRequest: Schema.NullOr(Schema.Number),
      pullRequestUrl: Schema.NullOr(Schema.String),
    }),
  ),
});

const ContextSchema = Schema.Struct({
  ok: Schema.Boolean,
  error: Schema.optional(Schema.String),
  baseBranch: Schema.String,
  baseSha: Schema.String,
  issueRevision: Schema.String,
  issueUpdatedAt: Schema.String,
  issueState: Schema.String,
  issueUrl: Schema.String,
  title: Schema.String,
  labels: Schema.Array(Schema.String),
  acceptanceCriteria: Schema.Array(Schema.String),
  openPullRequests: Schema.Array(Schema.Number),
  /** Open pull requests whose implementation marker names this issue. */
  markerPullRequests: Schema.Array(Schema.Number),
});

const PullRequestSchema = Schema.Struct({
  ok: Schema.Boolean,
  error: Schema.optional(Schema.String),
  number: Schema.Number,
  url: Schema.String,
  state: Schema.String,
  isDraft: Schema.Boolean,
  head: Schema.String,
  baseBranch: Schema.String,
  base: Schema.String,
  body: Schema.String,
  implementationPhase: Schema.NullOr(Schema.String),
});

const CiSchema = Schema.Struct({
  state: Schema.String,
  head: Schema.String,
  evidence: Schema.String,
  failing: Schema.Array(Schema.String),
});

const ReviewRecordSchema = Schema.Struct({
  head: Schema.String,
  base: Schema.String,
  baseBranch: Schema.String,
  issueRevision: Schema.String,
  requirementsFingerprint: Schema.String,
  outcome: Schema.String,
  completed: Schema.Boolean,
  findings: Schema.Array(Schema.Unknown),
});

const PlanSchema = Schema.Struct({
  startStage: Schema.String,
  restart: Schema.Boolean,
  resumeReasons: Schema.Array(Schema.String),
  runTriage: Schema.Boolean,
  triageReasons: Schema.Array(Schema.String),
  triageAuthorized: Schema.Boolean,
  assessmentSource: Schema.Literals(["supplied", "stored", "invoke"]),
  assessmentReasons: Schema.Array(Schema.String),
  pullRequest: Schema.NullOr(Schema.Number),
  approvedHead: Schema.NullOr(Schema.String),
});

const FindingSchema = Schema.Struct({
  id: Schema.String,
  severity: Schema.String,
  category: Schema.String,
  requirement: Schema.String,
  file: Schema.String,
  line: Schema.NullOr(Schema.Number),
  evidence: Schema.Array(Schema.String),
  defect: Schema.String,
  correction: Schema.String,
});

const RequirementSchema = Schema.Struct({
  id: Schema.String,
  requirement: Schema.String,
  status: Schema.String,
  evidence: Schema.Array(Schema.String),
  note: Schema.String,
});

const ChildRunSchema = Schema.Struct({
  stage: Schema.String,
  workflow: Schema.String,
  run: Schema.String,
  outcome: Schema.String,
});

const CorrectionSchema = Schema.Struct({
  attempt: Schema.Number,
  reviewRun: Schema.String,
  prepareRun: Schema.String,
  outcome: Schema.String,
  head: Schema.String,
});

const StageSchema = Schema.Literals([
  "triage",
  "assess",
  "decompose",
  "implement",
  "review",
  "correct",
  "prepare",
  "approve",
  "merge",
  "verify",
  "done",
]);

const ResultSchema = Schema.Struct({
  repository: Schema.String,
  issue: Schema.Number,
  issueUrl: Schema.String,
  title: Schema.String,
  outcome: Schema.Literals([
    "delivered",
    "reviewed",
    "needs-decomposition",
    "blocked",
    "needs-human",
    "already-delivered",
    "budget-exhausted",
  ]),
  mode: Schema.Literals(["review-only", "merge"]),
  stage: StageSchema,
  summary: Schema.String,
  rationale: Schema.String,
  triage: Schema.Struct({
    run: Schema.NullOr(Schema.String),
    action: Schema.NullOr(Schema.String),
    mode: Schema.NullOr(Schema.String),
  }),
  assessment: Schema.Struct({
    source: Schema.Literals(["supplied", "stored", "invoked", "nested", "none"]),
    outcome: Schema.NullOr(Schema.String),
    fresh: Schema.Boolean,
    baseSha: Schema.NullOr(Schema.String),
    issueRevision: Schema.NullOr(Schema.String),
    run: Schema.NullOr(Schema.String),
  }),
  decomposition: Schema.Struct({
    run: Schema.NullOr(Schema.String),
    outcome: Schema.NullOr(Schema.String),
    actionable: Schema.Array(Schema.Number),
    blocked: Schema.Array(Schema.Number),
  }),
  implementation: Schema.Struct({
    run: Schema.NullOr(Schema.String),
    outcome: Schema.NullOr(Schema.String),
    pullRequest: Schema.NullOr(Schema.Number),
    url: Schema.NullOr(Schema.String),
    head: Schema.NullOr(Schema.String),
    readyForReview: Schema.Boolean,
  }),
  review: Schema.Struct({
    run: Schema.NullOr(Schema.String),
    outcome: Schema.NullOr(Schema.String),
    approvedHead: Schema.NullOr(Schema.String),
    findings: Schema.Array(FindingSchema),
    requirements: Schema.Array(RequirementSchema),
  }),
  corrections: Schema.Array(CorrectionSchema),
  ci: Schema.Struct({ state: Schema.String, head: Schema.String, evidence: Schema.String }),
  merge: Schema.Struct({
    run: Schema.NullOr(Schema.String),
    status: Schema.String,
    mergeCommit: Schema.NullOr(Schema.String),
    validated: Schema.Boolean,
  }),
  verification: Schema.Struct({
    integrated: Schema.Boolean,
    state: Schema.String,
    note: Schema.String,
  }),
  childRuns: Schema.Array(ChildRunSchema),
  blockers: Schema.Array(Schema.String),
  nextAction: Schema.String,
  snapshot: Schema.Struct({ baseSha: Schema.String, issueRevision: Schema.String }),
  models: Schema.Array(ModelEntry),
  limitations: Schema.Array(Schema.String),
});

// ---------------------------------------------------------------------------
// Steps. Every store read, clock read and subprocess lives in one.
// ---------------------------------------------------------------------------

function io<A>(fn: (signal: AbortSignal) => Promise<A>) {
  return Effect.tryPromise({ try: fn, catch: (error: unknown) => String(error) });
}

function readContextStep(payload: any) {
  return Effect.gen(function* () {
    const gathered = yield* io(() =>
      gatherContext({
        project: payload.project,
        repository: payload.repository,
        issue: payload.issue,
        baseBranch: payload.baseBranch,
        labels: payload.labels,
        docs: payload.docs,
        requirements: payload.requirements,
      }),
    );
    if (!gathered.ok || !gathered.issue) {
      return {
        ok: false,
        error: gathered.error ?? "the issue could not be read",
        baseBranch: gathered.baseBranch,
        baseSha: gathered.baseSha,
        issueRevision: gathered.issueRevision,
        issueUpdatedAt: "",
        issueState: "",
        issueUrl: `https://github.com/${payload.repository}/issues/${payload.issue}`,
        title: "",
        labels: [],
        acceptanceCriteria: [],
        openPullRequests: [],
        markerPullRequests: [],
      };
    }
    const openPullRequests = (gathered.pullRequests ?? [])
      .filter((pr: any) => String(pr.state ?? "").toUpperCase() !== "CLOSED")
      .map((pr: any) => Number(pr.number))
      .slice(0, 5);
    // Only a pull request whose own marker names this issue may be resumed as
    // its implementation; an unrelated open PR is not a delivery candidate.
    const markers = yield* io(async () => {
      const owned: number[] = [];
      for (const number of openPullRequests) {
        const read = await readPullRequest(payload.repository, number);
        if (read.ok && read.pullRequest && markerBelongsToIssue(read.pullRequest.body, payload.repository, payload.issue)) {
          owned.push(number);
        }
      }
      return owned;
    });
    return {
      ok: true,
      baseBranch: gathered.baseBranch,
      baseSha: gathered.baseSha,
      issueRevision: gathered.issueRevision,
      issueUpdatedAt: String(gathered.issue.updatedAt ?? ""),
      issueState: String(gathered.issue.state ?? "OPEN").toUpperCase(),
      issueUrl: String(gathered.issue.url ?? ""),
      title: String(gathered.issue.title ?? ""),
      labels: gathered.labels ?? [],
      acceptanceCriteria: (gathered.requirements?.acceptanceCriteria ?? []).slice(0, 40),
      openPullRequests,
      markerPullRequests: markers,
    };
  });
}

function readRecordsStep(payload: any) {
  return Effect.gen(function* () {
    const delivery = Option.getOrUndefined(
      yield* store.entry(deliveryKey(payload.repository, payload.issue), DeliveryStateSchema).get,
    );
    const assessment = Option.getOrUndefined(
      yield* store.entry(assessmentKey(payload.repository, payload.issue), StoredAssessmentSchema).get,
    );
    const triage = Option.getOrUndefined(
      yield* store.entry(triageKey(payload.repository, payload.issue), TriageRecordSchema).get,
    );
    const implementation = Option.getOrUndefined(
      yield* store.entry(implementationStateKey(payload.repository, payload.issue), Schema.Unknown).get,
    ) as any;
    return {
      delivery: delivery ?? null,
      assessment: assessment ?? null,
      triage: triage ?? null,
      implementation: implementation
        ? {
            runId: String(implementation.runId ?? ""),
            status: String(implementation.status ?? ""),
            pullRequest:
              typeof implementation.pullRequestNumber === "number" ? implementation.pullRequestNumber : null,
            pullRequestUrl: implementation.pullRequestUrl ? String(implementation.pullRequestUrl) : null,
          }
        : null,
    };
  });
}

/** One bounded `gh` read of the delivery pull request, or of an existing one. */
function readPullRequestStep(payload: any, number: number) {
  return io(async () => {
    if (!number) {
      return {
        ok: false,
        error: "no pull request number",
        number: 0,
        url: "",
        state: "UNKNOWN",
        isDraft: false,
        head: "",
        baseBranch: payload.baseBranch ?? "main",
        base: "",
        body: "",
        implementationPhase: null,
      };
    }
    const read = await readPullRequest(payload.repository, number);
    if (!read.ok || !read.pullRequest) {
      return {
        ok: false,
        error: read.error ?? "gh pr view failed",
        number,
        url: "",
        state: "UNKNOWN",
        isDraft: false,
        head: "",
        baseBranch: payload.baseBranch ?? "main",
        base: "",
        body: "",
        implementationPhase: null,
      };
    }
    const pr = read.pullRequest;
    return {
      ok: true,
      number: Number(pr.number),
      url: pr.url,
      state: pr.state,
      isDraft: pr.isDraft,
      head: pr.headRefOid,
      baseBranch: pr.baseRefName,
      // `baseRefOid` is the base commit the review snapshot binds to. It is read
      // from the same GitHub field a review uses, so the two cannot diverge.
      base: await readBaseOid(payload.repository, pr.baseRefName),
      body: pr.body,
      implementationPhase: parsePrMarker(pr.body)?.phase ?? null,
    };
  });
}

/** CI on one exact head; the observation never passes for a different commit. */
function observeCiStep(payload: any, input: { number: number; head: string; baseBranch: string }, todo: any) {
  return io(async (signal) => {
    const observed = await observe({
      repository: payload.repository,
      number: input.number,
      sha: input.head,
      base: input.baseBranch,
      required: payload.verification?.require ?? [],
      providers: payload.verification?.providers,
      includeMergeRef: payload.verification?.includeMergeRef !== false,
      protectionPolicy: payload.verification?.branchProtection,
      reviewsPolicy: payload.verification?.reviewsRequired,
      deadlineMs: 0,
      timeoutMinutes: todo.ciTimeoutMinutes,
      signal,
    });
    return {
      state: observed.observation.state,
      head: observed.observation.head,
      evidence: observed.observation.evidence,
      failing: observed.observation.checks
        .filter((check: any) => check.bucket !== "pass" && check.bucket !== "skip")
        .map((check: any) => `${String(check.name)}:${String(check.bucket)}`)
        .slice(0, 20),
    };
  });
}

/** The base commit the review snapshot binds to, read from GitHub directly. */
async function readBaseOid(repository: string, branch: string): Promise<string> {
  const result = await gh(["api", `repos/${repository}/commits/${branch || "main"}`, "--jq", ".sha"]);
  return result.ok ? result.stdout.trim() : "";
}

// ---------------------------------------------------------------------------
// Workflow.
// ---------------------------------------------------------------------------

export const issueDeliveryWorkflow = workflow(
  "issue-delivery",
  { version: 1, payload: Payload, returns: ResultSchema },
  Effect.fn(function* (payload, run) {
    yield* title(`Deliver issue #${payload.issue}: ${payload.repository}`);
    yield* tags(["issue-delivery"]);
    yield* subject(`https://github.com/${payload.repository}/issues/${payload.issue}`);

    const issueUrl = `https://github.com/${payload.repository}/issues/${payload.issue}`;
    const runtimeMode = payload.agent?.runtimeMode ?? "full-access";
    const triageMode = payload.triage?.mode ?? "auto";
    const maxCorrections = numberInRange(payload.budgets?.corrections, 2, 0, 5);
    const reviewMinutes = numberInRange(payload.budgets?.reviewMinutes, 45, 5, 240);
    const implementationMinutes = numberInRange(payload.budgets?.implementationMinutes, 480, 15, 2880);
    const ciPollSeconds = numberInRange(payload.budgets?.ciPollSeconds, 60, 10, 3600);
    const ciTimeoutMinutes = numberInRange(payload.budgets?.ciTimeoutMinutes, 40, 1, 240);
    const mode = deliveryMode(payload);

    // ------------------------------------------------------------- context
    const context = yield* step("context", { returns: ContextSchema }, readContextStep(payload));
    if (!context.ok) {
      return {
        repository: payload.repository,
        issue: payload.issue,
        issueUrl,
        title: "",
        outcome: "blocked",
        mode,
        stage: "triage",
        summary: `Issue context could not be read: ${context.error ?? "unknown"}.`,
        rationale: "Without the issue, its base and its revision there is no merge candidate to reason about.",
        triage: { run: null, action: null, mode: null },
        assessment: {
          source: "none",
          outcome: null,
          fresh: false,
          baseSha: null,
          issueRevision: null,
          run: null,
        },
        decomposition: { run: null, outcome: null, actionable: [], blocked: [] },
        implementation: {
          run: null,
          outcome: null,
          pullRequest: null,
          url: null,
          head: null,
          readyForReview: false,
        },
        review: { run: null, outcome: null, approvedHead: null, findings: [], requirements: [] },
        corrections: [],
        ci: { state: "unknown", head: "", evidence: "missing" },
        merge: { run: null, status: "not-attempted", mergeCommit: null, validated: false },
        verification: { integrated: false, state: "unknown", note: "no merge candidate" },
        childRuns: [],
        blockers: ["issue-context-unreadable"],
        nextAction: "Fix repository access or the issue number, then run again.",
        snapshot: { baseSha: "", issueRevision: "" },
        models: [],
        limitations: [String(context.error ?? "issue context unreadable")],
      };
    }

    const current = { baseSha: context.baseSha, issueRevision: context.issueRevision };

    // ------------------------------------------------------------- records
    const records = yield* step("records", { returns: RecordsSchema }, readRecordsStep(payload));

    // The issue this run may deliver. A recorded implementation PR is the same
    // issue's pull request: it is resumed, never duplicated. A discovered PR
    // counts only when its own marker names this issue; an unrelated open PR is
    // not a delivery candidate.
    const knownPullRequest = records.implementation?.pullRequest ?? records.delivery?.pullRequest ?? null;
    const discoveredPullRequest =
      knownPullRequest ??
      context.openPullRequests.find((number) => context.markerPullRequests.includes(number)) ??
      null;

    const evidence = yield* step(
      "initial-evidence",
      {
        returns: Schema.Struct({
          review: Schema.NullOr(Schema.Unknown),
          ci: Schema.NullOr(CiSchema),
          head: Schema.NullOr(Schema.String),
          baseBranch: Schema.NullOr(Schema.String),
          base: Schema.NullOr(Schema.String),
        }),
      },
      Effect.gen(function* () {
        if (!discoveredPullRequest) {
          return { review: null, ci: null, head: null, baseBranch: null, base: null };
        }
        const read = yield* io(() => readPullRequest(payload.repository, discoveredPullRequest));
        if (!read.ok || !read.pullRequest) {
          return { review: null, ci: null, head: null, baseBranch: null, base: null };
        }
        const head = read.pullRequest.headRefOid;
        const existing = Option.getOrUndefined(
          yield* store.entry(reviewKey(payload.repository, discoveredPullRequest, head), Schema.Unknown).get,
        );
        // CI is read only when a persisted review could make it matter: it
        // decides whether a resumed run may continue at `merge` or must prepare.
        const ci = existing
          ? yield* observeCiStep(
              payload,
              { number: discoveredPullRequest, head, baseBranch: read.pullRequest.baseRefName },
              { ciTimeoutMinutes },
            )
          : null;
        return {
          review: existing ?? null,
          ci,
          head,
          baseBranch: read.pullRequest.baseRefName,
          base: yield* io(() => readBaseOid(payload.repository, read.pullRequest.baseRefName)),
        };
      }),
    );
    const initialReview = evidence.review;
    const initialCi = evidence.ci;
    const initialHead = evidence.head;
    const deliveryBase = evidence.base;

    // ---------------------------------------------------------------- plan
    const plan = yield* step(
      "plan",
      { returns: PlanSchema },
      Effect.sync(() => {
        // A resume hint from the persisted review. The binding fingerprint here is
        // the one the payload and issue imply; if triage later adds a residual,
        // the approval step recomputes it and the hint correctly stops counting.
        const plannedFingerprint = requirementsFingerprint({
          objective: String(payload.objective ?? context.title ?? issueUrl),
          acceptanceCriteria:
            payload.acceptanceCriteria && payload.acceptanceCriteria.length > 0
              ? payload.acceptanceCriteria.map(String)
              : context.acceptanceCriteria,
          issues: [payload.issue],
        });
        const approval = initialReview
          ? approvalFromRecord(initialReview, {
              repository: payload.repository,
              pullRequest: discoveredPullRequest ?? 0,
              // The recorded head must match the pull request's *actual* head; a
              // record compared with itself proves nothing.
              head: String(initialHead ?? ""),
              base: String(deliveryBase ?? context.baseSha),
              baseBranch: context.baseBranch,
              issueRefs: [payload.issue],
              issueRevision: issueRevisionOf([
                { number: payload.issue, updatedAt: context.issueUpdatedAt || context.issueRevision },
              ]),
              requirementsFingerprint: plannedFingerprint,
            })
          : null;
        const approvedHead = approval?.approved ? (approval.snapshot?.head ?? null) : null;
        const ciAtHead =
          initialCi && approvedHead ? ciEvidence(initialCi, approvedHead) : { passing: false };
        const resumed = resumePlan({
          state: records.delivery,
          current,
          hasPullRequest: Boolean(discoveredPullRequest),
          approvedHead,
          currentHead: initialHead,
          ciPassing: Boolean(ciAtHead.passing),
        });
        const triage = triageAuthorization(records.triage, {
          ...current,
          state: context.issueState,
        });
        const supplied = assessmentEvidence(payload.assessment, current);
        const requirement = triageRequirement({
          mode: triageMode,
          triageAuthorized: triage.authorized,
          assessmentSupplied: supplied.fresh,
        });
        const planned = assessmentPlan({
          supplied: payload.assessment,
          stored: records.assessment?.assessment,
          current,
        });
        return {
          startStage: resumed.startStage,
          restart: resumed.restart,
          resumeReasons: resumed.reasons,
          runTriage: resumed.startStage === "triage" && requirement.required,
          triageReasons: requirement.reasons,
          triageAuthorized: triage.authorized,
          assessmentSource: planned.source,
          assessmentReasons: planned.reasons,
          pullRequest: discoveredPullRequest,
          approvedHead,
        };
      }),
    );

    const hasPullRequest = Boolean(discoveredPullRequest);

    // --------------------------------------------------------------- state
    const opened = yield* step(
      "state-open",
      { returns: DeliveryStateSchema },
      Effect.gen(function* () {
        const at = new Date().toISOString();
        const previous = records.delivery;
        const base: DeliveryState = {
          issue: payload.issue,
          repository: payload.repository,
          stage: plan.startStage as DeliveryState["stage"],
          mode,
          baseSha: context.baseSha,
          issueRevision: context.issueRevision,
          runId: run.id,
          startedAt: previous?.startedAt ?? at,
          updatedAt: at,
          triageRun: previous?.triageRun ?? null,
          assessmentRun: previous?.assessmentRun ?? null,
          decompositionRun: previous?.decompositionRun ?? null,
          implementationRun: previous?.implementationRun ?? null,
          pullRequest: discoveredPullRequest,
          reviewRun: previous?.reviewRun ?? null,
          reviewedHead: previous?.reviewedHead ?? null,
          reviewOutcome: previous?.reviewOutcome ?? null,
          corrections: previous?.corrections ?? 0,
          prepareRun: previous?.prepareRun ?? null,
          mergeRun: previous?.mergeRun ?? null,
          blockers: previous?.blockers ?? [],
        };
        // Requirements or the base moved: every earlier stage decision is for a
        // superseded snapshot. Keep the pull request itself, restart the stages.
        const next: DeliveryState = plan.restart
          ? {
              ...base,
              stage: "triage",
              triageRun: null,
              assessmentRun: null,
              decompositionRun: null,
              reviewRun: null,
              reviewedHead: null,
              reviewOutcome: null,
              prepareRun: null,
              mergeRun: null,
            }
          : base;
        yield* store.entry(deliveryKey(payload.repository, payload.issue), DeliveryStateSchema).set(next);
        return next;
      }),
    );

    let state: DeliveryState = opened;
    const persist = function* (label: string, patch: Partial<DeliveryState>) {
      const written = yield* step(
        `state-${label}`,
        { returns: DeliveryStateSchema },
        Effect.gen(function* () {
          const next: DeliveryState = { ...state, ...patch, updatedAt: new Date().toISOString() };
          yield* store.entry(deliveryKey(payload.repository, payload.issue), DeliveryStateSchema).set(next);
          return next;
        }),
      );
      state = written;
    };

    // ---------------------------------------------------- result accumulators
    const childRuns: Array<{ stage: string; workflow: string; run: string; outcome: string }> = [];
    const corrections: Array<{
      attempt: number;
      reviewRun: string;
      prepareRun: string;
      outcome: string;
      head: string;
    }> = [];
    const blockers: string[] = [];
    // issue-delivery has no model role: every model turn belongs to a child, and
    // each child records its own attempts in its own run. The empty `models`
    // array in the result is the shape the contract fixes, not missing evidence.
    const limitations: string[] = [
      "issue-delivery starts no agent of its own; model attempts and fallbacks are recorded by each child run (see childRuns).",
    ];
    const reviewed: any = {
      triage: { run: state.triageRun, action: records.triage?.action ?? null, mode: records.triage?.mode ?? null },
      assessment: {
        source: plan.assessmentSource === "invoke" ? "none" : plan.assessmentSource,
        outcome: String(records.assessment?.assessment?.outcome ?? ""),
        fresh: plan.assessmentSource !== "invoke",
        baseSha: String(records.assessment?.baseSha ?? context.baseSha) || null,
        issueRevision: String(records.assessment?.issueRevision ?? context.issueRevision) || null,
        run: state.assessmentRun,
      },
      decomposition: { run: null as string | null, outcome: null as string | null, actionable: [] as number[], blocked: [] as number[] },
      implementation: {
        run: state.implementationRun,
        outcome: null as string | null,
        pullRequest: discoveredPullRequest,
        url: null as string | null,
        head: null as string | null,
        readyForReview: false,
      },
      review: { run: state.reviewRun, outcome: null as string | null, approvedHead: null as string | null, findings: [] as any[], requirements: [] as any[] },
      ci: { state: initialCi?.state ?? "unknown", head: initialCi?.head ?? "", evidence: initialCi?.evidence ?? "missing" },
    };

    const childKey = (name: string) => `${deliveryKey(payload.repository, payload.issue)}/${name}/${run.id}`;

    /** Record a child's run id by the key it was invoked with. */
    const childRunId = function* (label: string, key: string) {
      const found = yield* step(
        `child-${label}`,
        { returns: Schema.Struct({ id: Schema.String }) },
        Effect.gen(function* () {
          const rows = yield* runs({ keyPrefix: key });
          return { id: String(rows[0]?.id ?? key) };
        }),
      );
      return found.id;
    };

    const finish = (input: {
      outcome: any;
      stage: any;
      summary: string;
      rationale: string;
      nextAction: string;
      extraBlockers?: string[];
      merge?: any;
      verification?: any;
    }) => ({
      repository: payload.repository,
      issue: payload.issue,
      issueUrl: context.issueUrl || issueUrl,
      title: context.title,
      outcome: input.outcome,
      mode: state.mode,
      stage: input.stage,
      summary: input.summary,
      rationale: input.rationale,
      triage: reviewed.triage,
      assessment: reviewed.assessment,
      decomposition: reviewed.decomposition,
      implementation: reviewed.implementation,
      review: reviewed.review,
      corrections,
      ci: reviewed.ci,
      merge: input.merge ?? { run: null, status: "not-attempted", mergeCommit: null, validated: false },
      verification: input.verification ?? { integrated: false, state: "not-attempted", note: "" },
      childRuns,
      blockers: [...new Set([...blockers, ...(input.extraBlockers ?? [])])],
      nextAction: input.nextAction,
      snapshot: current,
      models: [],
      limitations,
    });

    // -------------------------------------------------------------- triage
    let triageAction: string | null = records.triage?.action ?? null;
    let residual: any = records.triage?.residual ?? null;

    // A stored terminal triage action still ends the lifecycle when triage
    // itself is skipped. Starting work a person was told not to start is exactly
    // the failure triage exists to prevent.
    const storedTerminal = storedTriageIntent(records.triage, {
      ...current,
      state: context.issueState,
    });
    if (storedTerminal && !plan.runTriage) {
      reviewed.triage = {
        run: state.triageRun,
        action: triageAction,
        mode: records.triage?.mode ?? null,
      };
      yield* persist("triage-recorded-terminal", { stage: "done" });
      return finish({
        outcome: storedTerminal.terminal ?? "needs-human",
        stage: "done",
        summary: `The stored triage record ended this lifecycle: ${storedTerminal.reasons.join("; ")}.`,
        rationale: storedTerminal.reasons.join("; "),
        nextAction:
          storedTerminal.terminal === "needs-human"
            ? "Answer the question triage raised, then run again."
            : "No implementation is required by this lifecycle.",
        extraBlockers: storedTerminal.reasons.map((reason) => `triage:${reason}`),
      });
    }

    if (plan.runTriage) {
      const key = childKey("triage");
      const ended = yield* invoke(
        "triage",
        issueTriageWorkflow,
        {
          project: payload.project,
          repository: payload.repository,
          issue: payload.issue,
          baseBranch: payload.baseBranch,
          mode: triageMode === "publish" ? "publish" : "preview",
          publication: {
            authorize: triageMode === "publish",
            leaseMinutes: 60,
            createResidualIssue: payload.triage?.createResidualIssue === true,
            inheritLabels: payload.labels?.readyForAgent ?? [],
          },
          labels: payload.labels,
          docs: payload.docs,
          requirements: payload.requirements,
          assessment: payload.assessment,
          budgets: { maxMinutes: 30 },
          agent: { runtimeMode },
          // This lifecycle run is not in-flight implementation work; without
          // this the child triage would block on its own parent.
          ignoreRuns: [run.id],
          // This issue's own implementation PR is resumed, not foreign work.
          ignorePullRequests: discoveredPullRequest ? [discoveredPullRequest] : [],
        },
        { key },
      );
      const triageRunId = yield* childRunId("triage", key);
      childRuns.push(childRun("triage", "issue-triage", triageRunId, ended.outcome));
      const terminal = childTerminal(ended.outcome, ended.value, (value) => typeof value?.action === "string");
      if (!terminal.canContinue) {
        blockers.push(...terminal.reasons.map((reason) => `triage:${reason}`));
        yield* persist("triage-failed", { stage: "triage", blockers });
        return finish({
          outcome: "blocked",
          stage: "triage",
          summary: `Triage did not complete: ${ended.reason ?? terminal.reasons.join(", ")}.`,
          rationale: "Without a triage decision there is no authorization to implement.",
          nextAction: "Resolve the triage limitation, then run again.",
        });
      }
      triageAction = String(ended.value.action);
      residual = ended.value.residual ?? null;
      reviewed.triage = {
        run: triageRunId,
        action: triageAction,
        mode: String(ended.value.mode ?? "preview"),
      };
      const intent = triageIntent(triageAction);
      yield* persist("triage", { stage: "assess", triageRun: triageRunId, blockers: [] });
      if (intent.terminal) {
        yield* persist("triage-terminal", { stage: "done" });
        return finish({
          outcome: intent.terminal,
          stage: "done",
          summary: `Triage ended this lifecycle: ${intent.reasons.join("; ")}.`,
          rationale: intent.reasons.join("; "),
          nextAction:
            intent.terminal === "needs-human"
              ? "Answer the question triage raised, then run again."
              : "No implementation is required by this lifecycle.",
          extraBlockers: intent.reasons.map((reason) => `triage:${reason}`),
        });
      }
    }

    // -------------------------------------------------------------- assess
    let assessment: any =
      plan.assessmentSource === "supplied"
        ? payload.assessment
        : plan.assessmentSource === "stored"
          ? records.assessment?.assessment
          : null;

    if (!assessment) {
      const key = childKey("assess");
      const ended = yield* invoke(
        "assess",
        assessWorkflowV9,
        {
          project: payload.project,
          repository: payload.repository,
          issue: payload.issue,
          baseBranch: payload.baseBranch,
          labels: payload.labels,
          docs: payload.docs,
          requirements: payload.requirements,
          ignoreRuns: [run.id],
          // This issue's own implementation PR is resumed, not foreign work.
          ignorePullRequests: discoveredPullRequest ? [discoveredPullRequest] : [],
          exploration: { timeoutMinutes: 20, advisoryToolCalls: 60 },
          agent: { runtimeMode },
        },
        { key },
      );
      const assessmentRunId = yield* childRunId("assess", key);
      childRuns.push(childRun("assess", "issue-assess", assessmentRunId, ended.outcome));
      const terminal = childTerminal(ended.outcome, ended.value, (value) => typeof value?.outcome === "string");
      if (!terminal.canContinue) {
        blockers.push(...terminal.reasons.map((reason) => `assess:${reason}`));
        reviewed.assessment = {
          source: "invoked",
          outcome: null,
          fresh: false,
          baseSha: current.baseSha || null,
          issueRevision: current.issueRevision || null,
          run: assessmentRunId,
        };
        yield* persist("assess-failed", {
          stage: "assess",
          assessmentRun: assessmentRunId,
          blockers,
        });
        return finish({
          outcome: "blocked",
          stage: "assess",
          summary: `The assessment did not complete: ${ended.reason ?? terminal.reasons.join(", ")}.`,
          rationale: "Without a fresh assessment there is no authorization to implement.",
          nextAction: "Resolve the assessment limitation, then run again.",
        });
      }
      assessment = ended.value;
      reviewed.assessment = {
        source: "invoked",
        outcome: String(ended.value.outcome ?? ""),
        fresh: true,
        baseSha: current.baseSha || null,
        issueRevision: current.issueRevision || null,
        run: assessmentRunId,
      };
      yield* step(
        "assessment-save",
        { returns: Schema.Struct({ ok: Schema.Boolean }) },
        Effect.gen(function* () {
          yield* store.entry(assessmentKey(payload.repository, payload.issue), StoredAssessmentSchema).set({
            baseSha: current.baseSha,
            issueRevision: current.issueRevision,
            savedAt: new Date().toISOString(),
            assessment,
          });
          return { ok: true };
        }),
      );
      yield* persist("assess", { stage: "decompose", assessmentRun: assessmentRunId });
    }

    // ----------------------------------------------------------- decompose
    const decomposition = decompositionPlan({
      triageAction,
      assessment,
      authorize: payload.publication?.authorize === true,
    });
    if (!hasPullRequest && stageUpTo(plan.startStage, "decompose")) {
      if (decomposition.preview) {
        reviewed.decomposition = { run: null, outcome: "publication-not-authorized", actionable: [], blocked: [] };
        yield* persist("decompose-preview", { stage: "decompose" });
        return finish({
          outcome: "needs-decomposition",
          stage: "decompose",
          summary: `Issue #${payload.issue} requires decomposition and publication is not authorized.`,
          rationale: decomposition.reasons.join("; "),
          nextAction: "Re-run with publication.authorize true once the slices may be published.",
          extraBlockers: ["publication-not-authorized"],
        });
      }
      if (decomposition.invoke) {
        const key = childKey("decompose");
        const ended = yield* invoke(
          "decompose",
          decomposeWorkflow,
          {
            project: payload.project,
            repository: payload.repository,
            issue: payload.issue,
            baseBranch: payload.baseBranch,
            assessment,
            labels: payload.labels,
            docs: payload.docs,
            requirements: payload.requirements,
            publication: {
              mode: "publish",
              inheritLabels: payload.labels?.readyForAgent ?? [],
            },
            agent: { runtimeMode },
          },
          { key },
        );
        const decompositionRunId = yield* childRunId("decompose", key);
        childRuns.push(childRun("decompose", "issue-decompose", decompositionRunId, ended.outcome));
        const terminal = childTerminal(ended.outcome, ended.value, (value) => typeof value?.outcome === "string");
        reviewed.decomposition = {
          run: decompositionRunId,
          outcome: terminal.canContinue ? String(ended.value.outcome) : `child-${ended.outcome}`,
          actionable: terminal.canContinue
            ? (ended.value.actionable ?? []).map((slice: any) => Number(slice.number)).filter(Boolean)
            : [],
          blocked: terminal.canContinue
            ? (ended.value.blocked ?? []).map((slice: any) => Number(slice.number)).filter(Boolean)
            : [],
        };
        yield* persist("decompose", { stage: "decompose", decompositionRun: decompositionRunId });
        if (!terminal.canContinue) {
          blockers.push(...terminal.reasons.map((reason) => `decompose:${reason}`));
          return finish({
            outcome: "blocked",
            stage: "decompose",
            summary: `Decomposition did not complete: ${ended.reason ?? ended.outcome}.`,
            rationale: "An unvalidated decomposition is not a delivery plan.",
            nextAction: "Resolve the decomposition blocker, then run again.",
          });
        }
        return finish({
          outcome: "needs-decomposition",
          stage: "decompose",
          summary: `Issue #${payload.issue} was decomposed into validated slices; this lifecycle does not implement descendants.`,
          rationale: decomposition.reasons.join("; "),
          nextAction: "Run issue-delivery for each validated sub-issue; do not implement the parent in this run.",
        });
      }
    }

    // ------------------------------------------------------------ implement
    if (!hasPullRequest && stageUpTo(plan.startStage, "implement")) {
      const gate = implementationGate({
        assessment,
        current,
        partiallyDelivered: triageAction === "partially-delivered",
        hasResidual: Boolean(residual?.requirement),
      });
      if (!gate.allowed) {
        blockers.push(...gate.blockers);
        yield* persist("assessment-gate", { stage: "implement", blockers: gate.blockers });
        if (gate.outcome === "needs-decomposition") {
          return finish({
            outcome: "needs-decomposition",
            stage: "implement",
            summary: `The assessment requires decomposition of issue #${payload.issue}.`,
            rationale: gate.reasons.join("; "),
            nextAction: "Re-run with publication.authorize true to decompose the issue.",
          });
        }
        return finish({
          outcome: gate.outcome === "needs-human" ? "needs-human" : "blocked",
          stage: "implement",
          summary: `The fresh assessment does not authorize implementation of issue #${payload.issue}.`,
          rationale: gate.reasons.join("; "),
          nextAction:
            gate.outcome === "needs-human"
              ? "Answer the missing product decision the assessment raised."
              : "Gather a fresh, actionable assessment or fix the blocker, then run again.",
        });
      }

      const key = childKey("implement");
      const ended = yield* invoke(
        "implement",
        implementationWorkflow,
        {
          project: payload.project,
          repository: payload.repository,
          issue: payload.issue,
          baseBranch: payload.baseBranch,
          worktree: payload.worktree,
          assessment,
          labels: payload.labels,
          docs: payload.docs,
          requirements: payload.requirements,
          verification: payload.verification,
          budgets: { maxMinutes: implementationMinutes },
          lock: {},
          agent: { runtimeMode, timeout: payload.agent?.timeout },
          ignoreRuns: [run.id],
          pullRequest:
            triageAction === "partially-delivered" && residual
              ? {
                  title: `${context.title}: ${String(residual.title ?? "residual")}`.slice(0, 120),
                  body: [
                    `Residual obligation of #${payload.issue}: ${String(residual.requirement ?? "")}`,
                    "",
                    ...(Array.isArray(residual.acceptanceCriteria)
                      ? residual.acceptanceCriteria.map((entry: string) => `- ${entry}`)
                      : []),
                  ].join("\n"),
                }
              : undefined,
        },
        { key },
      );
      const implementationRunId = yield* childRunId("implement", key);
      childRuns.push(childRun("implement", "issue-implement", implementationRunId, ended.outcome));
      const terminal = childTerminal(ended.outcome, ended.value, (value) => typeof value?.outcome === "string");
      if (!terminal.canContinue) {
        blockers.push(...terminal.reasons.map((reason) => `implement:${reason}`));
        yield* persist("implement-failed", { stage: "implement", implementationRun: implementationRunId, blockers });
        return finish({
          outcome: "blocked",
          stage: "implement",
          summary: `issue-implement did not complete: ${ended.reason ?? terminal.reasons.join(", ")}.`,
          rationale: "A failed or cancelled implementation is never reinterpreted as success.",
          nextAction: "Inspect the failed implementation run, then resume or run this lifecycle again.",
        });
      }
      const accepted = implementationAccepted(ended.value);
      reviewed.implementation = {
        run: implementationRunId,
        outcome: String(ended.value.outcome ?? ""),
        pullRequest: accepted.accepted ? Number(ended.value.pullRequest.number) : null,
        url: accepted.accepted ? String(ended.value.pullRequest.url ?? "") || null : null,
        head: String(ended.value.headSha ?? "") || null,
        readyForReview: ended.value.readyForReview === true,
      };
      yield* persist("implement", {
        stage: "review",
        implementationRun: implementationRunId,
        pullRequest: reviewed.implementation.pullRequest,
      });
      if (!accepted.accepted) {
        blockers.push(...accepted.blockers);
        yield* persist("implementation-rejected", { stage: "implement", blockers: accepted.blockers });
        return finish({
          outcome: "blocked",
          stage: "implement",
          summary: `Implementation did not produce an acceptable pull request: ${accepted.blockers.join(", ")}.`,
          rationale: String(ended.value.rationale ?? accepted.blockers.join(", ")),
          nextAction: "Resolve the implementation blockers, then run again; a partial delivery is not a delivery.",
        });
      }
    }

    // --------------------------------------------------- delivery candidate
    const deliveryPr = yield* step(
      "delivery-pr",
      { returns: PullRequestSchema },
      readPullRequestStep(payload, Number(state.pullRequest ?? reviewed.implementation.pullRequest ?? 0)),
    );
    if (!deliveryPr.ok || !deliveryPr.head) {
      blockers.push("delivery-pull-request-unreadable");
      yield* persist("pr-unreadable", { stage: "review", blockers });
      return finish({
        outcome: "blocked",
        stage: "review",
        summary: "The delivery pull request could not be read, so no review could be bound to an exact head.",
        rationale: String(deliveryPr.error ?? "gh pr view failed"),
        nextAction: "Verify the pull request number and repository access, then run again.",
      });
    }
    reviewed.implementation = {
      ...reviewed.implementation,
      pullRequest: deliveryPr.number,
      url: deliveryPr.url,
      head: deliveryPr.head,
      readyForReview:
        reviewed.implementation.readyForReview || deliveryPr.implementationPhase === "ready",
    };

    const acceptanceCriteria =
      Array.isArray(residual?.acceptanceCriteria) && residual.acceptanceCriteria.length > 0
        ? residual.acceptanceCriteria.map(String)
        : payload.acceptanceCriteria && payload.acceptanceCriteria.length > 0
          ? payload.acceptanceCriteria.map(String)
          : context.acceptanceCriteria;
    const objective = residual?.title
      ? `Deliver the residual obligation of #${payload.issue}: ${String(residual.title)}`
      : String(payload.objective ?? context.title ?? issueUrl);
    const fingerprint = requirementsFingerprint({
      objective,
      acceptanceCriteria,
      issues: [payload.issue],
    });
    const snapshotBase = deliveryPr.base || context.baseSha;
    const snapshotFor = (head: string) =>
      reviewSnapshot({
        repository: payload.repository,
        pullRequest: deliveryPr.number,
        head,
        base: snapshotBase,
        baseBranch: deliveryPr.baseBranch,
        issue: payload.issue,
        // A review binds the issue revision it reviewed; `issueRevisionOf` is the
        // ReviewSnapshot convention.
        issueRevision: issueRevisionOf([
          { number: payload.issue, updatedAt: context.issueUpdatedAt || context.issueRevision },
        ]),
        requirementsFingerprint: fingerprint,
      });

    const reviewPayload = (head: string, ciAtHead: any) => ({
      project: payload.project,
      repository: payload.repository,
      pullRequest: deliveryPr.number,
      expectedHead: head,
      issues: [payload.issue],
      objective,
      acceptanceCriteria,
      assessment: {
        outcome: String(assessment?.outcome ?? ""),
        baseSha: current.baseSha,
        issueRevision: current.issueRevision,
      },
      implementationReport: {
        summary: String(reviewed.implementation.outcome ?? ""),
        claims: [],
      },
      verification: payload.verification,
      docs: { instructions: payload.docs?.instructions, adr: payload.docs?.adr, glossary: payload.docs?.glossary },
      ciObservation: ciAtHead ?? undefined,
      budgets: { maxMinutes: reviewMinutes, explorationMinutes: Math.max(10, reviewMinutes - 15) },
      agent: { runtimeMode, timeout: `${reviewMinutes} minutes` },
    });

    // --------------------------------------------------------------- review
    let reviewValue: any = null;
    let reviewRun: string | null = state.reviewRun;

    const persistedReview = yield* step(
      "review-read",
      { returns: Schema.Struct({ record: Schema.NullOr(ReviewRecordSchema) }) },
      Effect.gen(function* () {
        const record = Option.getOrUndefined(
          yield* store.entry(reviewKey(payload.repository, deliveryPr.number, deliveryPr.head), Schema.Unknown).get,
        );
        return { record: record ? (record as any) : null };
      }),
    );

    const reusableReview =
      persistedReview.record &&
      plan.startStage === "merge" &&
      plan.approvedHead === deliveryPr.head
        ? approvalFromRecord(persistedReview.record, snapshotFor(deliveryPr.head))
        : null;

    if (reusableReview?.approved) {
      reviewValue = {
        ...persistedReview.record,
        snapshot: snapshotFor(deliveryPr.head),
      };
      reviewed.review = {
        run: reviewRun,
        outcome: String(persistedReview.record?.outcome ?? ""),
        approvedHead: deliveryPr.head,
        findings: (persistedReview.record as any).findings ?? [],
        requirements: [],
      };
      limitations.push("Reused the persisted independent review for the unchanged head and requirements.");
    } else {
      const key = childKey("review");
      const ended = yield* invoke("review", prReviewWorkflow, reviewPayload(deliveryPr.head, initialCi), { key });
      const reviewChildRunId = yield* childRunId("review", key);
      childRuns.push(childRun("review", "pr-review", reviewChildRunId, ended.outcome));
      const terminal = childTerminal(ended.outcome, ended.value, (value) => typeof value?.outcome === "string");
      if (!terminal.canContinue) {
        blockers.push(...terminal.reasons.map((reason) => `review:${reason}`));
        yield* persist("review-failed", { stage: "review", reviewRun: reviewChildRunId, blockers });
        return finish({
          outcome: "blocked",
          stage: "review",
          summary: `The independent review did not complete: ${ended.reason ?? terminal.reasons.join(", ")}.`,
          rationale: "An incomplete review is never an approval.",
          nextAction: "Resolve the review limitation, then run again.",
        });
      }
      reviewValue = ended.value;
      reviewRun = reviewChildRunId;
      reviewed.review = {
        run: reviewChildRunId,
        outcome: String(ended.value.outcome ?? ""),
        approvedHead: String(ended.value.snapshot?.head ?? deliveryPr.head),
        findings: Array.isArray(ended.value.findings) ? ended.value.findings : [],
        requirements: Array.isArray(ended.value.verifiedRequirements) ? ended.value.verifiedRequirements : [],
      };
      yield* persist("review", {
        stage: "correct",
        reviewRun: reviewChildRunId,
        reviewedHead: String(ended.value.snapshot?.head ?? deliveryPr.head),
        reviewOutcome: String(ended.value.outcome ?? ""),
      });
    }

    // ------------------------------------------------------------ correction
    let preparedEvidence: any = null;
    let previousBlockingIds: string[] = [];
    let correctionStop: string | null = null;
    if (state.corrections > 0) {
      // The no-progress rule needs the ids the earlier attempt objected to, and
      // the durable state records only the count. The loop is still bounded, and
      // an unchanged finding stops it after at most `maxCorrections - recorded`
      // further rounds.
      limitations.push(
        `Resuming after ${state.corrections} recorded correction(s); the previous blocking ids were not durable, so no-progress detection restarts.`,
      );
    }

    for (let round = state.corrections; round <= maxCorrections; round += 1) {
      const decision = correctionPlan({
        review: reviewValue,
        attempt: round,
        maxAttempts: maxCorrections,
        previousBlockingIds,
      });
      if (!decision.correct) {
        correctionStop = decision.reasons.join(", ");
        break;
      }
      const reviewedHead = String(reviewValue?.snapshot?.head ?? deliveryPr.head);
      const prepareKey = childKey(`correct-${round + 1}`);
      const prepared = yield* invoke(
        `correct-${round + 1}`,
        prepareWorkflow,
        {
          project: payload.project,
          repository: payload.repository,
          pullRequest: deliveryPr.number,
          objective,
          acceptanceCriteria,
          // Preparation may not add a closing reference: only an authorized merge
          // may claim completion. Declaring `completes: true` here made a green,
          // approved PR block on `closing-reference-missing` forever.
          issues: [{ url: issueUrl, completes: false }],
          worktree: payload.worktree,
          verification: payload.verification,
          budgets: {
            corrections: 1,
            maxMinutes: reviewMinutes,
            ciPollSeconds,
            ciTimeoutMinutes,
          },
          method: payload.merge?.method,
          cleanup: { deleteRemoteBranch: false, removeWorktree: false, removeAdopted: false },
          comment: { onIssues: false },
          agent: { runtimeMode, timeout: `${reviewMinutes} minutes` },
          review: decision.prepareReview,
        },
        { key: prepareKey },
      );
      const prepareRunId = yield* childRunId(`correct-${round + 1}`, prepareKey);
      childRuns.push(childRun(`correct-${round + 1}`, "pr-prepare", prepareRunId, prepared.outcome));
      if (prepared.outcome !== "completed") {
        blockers.push(`correction-prepare:${prepared.outcome}`);
        correctionStop = `pr-prepare did not complete: ${prepared.reason ?? prepared.outcome}`;
        break;
      }
      if (prepared.value.ready !== true) {
        preparedEvidence = prepared.value;
        blockers.push(...(prepared.value.blockers ?? []), "correction-did-not-reach-readiness");
        correctionStop = "preparation did not reach readiness";
        break;
      }

      previousBlockingIds = decision.blockingIds;
      const head = String(prepared.value.head ?? reviewedHead);
      // The last correction already brought this head to readiness. Reusing it
      // is not a skipped gate: the approval below is still revalidated against
      // the actual pull-request head immediately before the review read.
      preparedEvidence = prepared.value;
      limitations.push(`Correction ${round + 1} left the pull request prepared at ${head.slice(0, 10)}.`);
      // The correction child is the only authority on what it changed: its own
      // result names the new head and the CI it observed there.
      const ciAtCorrection = prepared.value.preMergeCi;
      const correctionCi = ciEvidence(
        ciAtCorrection ? { state: ciAtCorrection.state, head: ciAtCorrection.head, evidence: ciAtCorrection.evidence } : null,
        head,
      );
      if (!correctionCi.passing) {
        limitations.push(
          `Correction ${round + 1} completed but CI on ${head.slice(0, 10)} is ${correctionCi.reasons.join(", ")}; the review still runs on that exact head.`,
        );
      }
      reviewed.ci = { state: correctionCi.state, head: correctionCi.head, evidence: correctionCi.evidence };
      // The correction moved the head, so the previous approval is stale by
      // definition: a new independent session reviews the new candidate.
      const reReviewKey = childKey(`re-review-${round + 1}`);
      const reReview = yield* invoke(
        `re-review-${round + 1}`,
        prReviewWorkflow,
        reviewPayload(head, {
          state: correctionCi.state,
          head,
          evidence: correctionCi.evidence,
          checks: [],
        }),
        { key: reReviewKey },
      );
      const reReviewRunId = yield* childRunId(`re-review-${round + 1}`, reReviewKey);
      childRuns.push(childRun(`re-review-${round + 1}`, "pr-review", reReviewRunId, reReview.outcome));
      corrections.push({
        attempt: round + 1,
        reviewRun: reReviewRunId,
        prepareRun: prepareRunId,
        outcome: reReview.outcome === "completed" ? String(reReview.value?.outcome ?? "") : `child-${reReview.outcome}`,
        head,
      });
      yield* persist(`correct-${round + 1}`, {
        stage: "correct",
        corrections: round + 1,
        prepareRun: prepareRunId,
        reviewRun: reReviewRunId,
        reviewedHead: head,
        reviewOutcome: String(reReview.value?.outcome ?? "") || null,
      });
      if (reReview.outcome !== "completed") {
        blockers.push(`re-review:${reReview.outcome}`);
        correctionStop = `the independent re-review did not complete: ${reReview.reason ?? reReview.outcome}`;
        break;
      }
      reviewValue = reReview.value;
      reviewRun = reReviewRunId;
      reviewed.review = {
        run: reReviewRunId,
        outcome: String(reReview.value.outcome ?? ""),
        approvedHead: String(reReview.value.snapshot?.head ?? head),
        findings: Array.isArray(reReview.value.findings) ? reReview.value.findings : [],
        requirements: Array.isArray(reReview.value.verifiedRequirements)
          ? reReview.value.verifiedRequirements
          : [],
      };
    }

    // A stop is only a blocker when it is not simply "the review approved".
    if (correctionStop && correctionStop !== "approved") {
      blockers.push(`correction-stop:${correctionStop}`);
    } else if (correctionStop === "approved" && corrections.length > 0) {
      limitations.push(`Corrections ended after ${corrections.length} round(s) with an approval.`);
    }
    if (String(reviewValue?.outcome ?? "") !== "approved") {
      blockers.push(
        ...blockingFindings(reviewValue?.findings).map((id) => `unresolved-finding:${id}`),
      );
      yield* persist("blocked-by-review", {
        stage: "correct",
        blockers,
        reviewOutcome: String(reviewValue?.outcome ?? "missing"),
      });
      return finish({
        outcome: "blocked",
        stage: "correct",
        summary: `Issue #${payload.issue} was not delivered: an independent review did not approve the candidate (${String(
          reviewValue?.outcome ?? "missing",
        )}).`,
        rationale: String(
          reviewValue?.summary ?? reviewValue?.nextAction ?? correctionStop ?? "review did not approve",
        ),
        nextAction:
          String(reviewValue?.outcome ?? "") === "changes-required"
            ? "Correct the blocking findings, or record why they are accepted; delivery needs an approval."
            : "Obtain the evidence the review asked for, then run again.",
      });
    }

    // -------------------------------------------------------------- prepare
    let prepared: any = preparedEvidence;
    const reusePrepared = plan.startStage === "merge" && plan.approvedHead === deliveryPr.head;
    if (reusePrepared && !prepared) {
      prepared = {
        ready: true,
        head: deliveryPr.head,
        baseBranch: deliveryPr.baseBranch,
        blockers: [],
        summary: "reused the recorded preparation",
        worktree: null,
        preMergeCi: initialCi ? { state: initialCi.state, head: initialCi.head, evidence: initialCi.evidence } : null,
      };
      limitations.push("Reused the recorded preparation; the approval and CI evidence still match its head.");
    }
    if (!prepared) {
      const key = childKey("prepare");
      const ended = yield* invoke(
        "prepare",
        prepareWorkflow,
        {
          project: payload.project,
          repository: payload.repository,
          pullRequest: deliveryPr.number,
          objective,
          acceptanceCriteria,
          // Preparation may not add a closing reference: only an authorized merge
          // may claim completion. Declaring `completes: true` here made a green,
          // approved PR block on `closing-reference-missing` forever.
          issues: [{ url: issueUrl, completes: false }],
          worktree: payload.worktree,
          verification: payload.verification,
          budgets: {
            corrections: 1,
            maxMinutes: Math.max(reviewMinutes, 120),
            ciPollSeconds,
            ciTimeoutMinutes,
          },
          method: payload.merge?.method,
          cleanup: { deleteRemoteBranch: false, removeWorktree: false, removeAdopted: false },
          comment: { onIssues: false },
          agent: { runtimeMode, timeout: `${reviewMinutes} minutes` },
        },
        { key },
      );
      const prepareRunId = yield* childRunId("prepare", key);
      childRuns.push(childRun("prepare", "pr-prepare", prepareRunId, ended.outcome));
      yield* persist("prepare", { stage: "approve", prepareRun: prepareRunId });
      if (ended.outcome !== "completed") {
        blockers.push(`prepare:${ended.outcome}`);
        return finish({
          outcome: "blocked",
          stage: "prepare",
          summary: `pr-prepare did not complete: ${ended.reason ?? ended.outcome}.`,
          rationale: "An unprepared pull request is not a merge candidate.",
          nextAction: "Resolve the preparation blocker, then run again.",
        });
      }
      if (ended.value.ready !== true) {
        blockers.push(...(ended.value.blockers ?? []), "prepare-did-not-reach-readiness");
        return finish({
          outcome: ended.value.status === "budget-exhausted" ? "budget-exhausted" : "blocked",
          stage: "prepare",
          summary: `Preparation did not reach readiness: ${(ended.value.blockers ?? []).join(", ") || ended.value.summary}.`,
          rationale: String(ended.value.summary ?? ""),
          nextAction: "Resolve the preparation blockers, then run again.",
        });
      }
      prepared = ended.value;
    }

    // -------------------------------------------------------------- approve
    let approval = { approved: false, outcome: null as any, snapshot: null as any, blockers: [] as string[] };
    const preparedHead = String(prepared.head ?? deliveryPr.head);

    if (String(reviewValue?.snapshot?.head ?? "") !== preparedHead) {
      // pr-prepare moved the head. An approval for the earlier head is stale, so
      // a new independent session reviews the exact prepared candidate.
      const key = childKey("review-after-prepare");
      const ended = yield* invoke(
        "review-after-prepare",
        prReviewWorkflow,
        reviewPayload(preparedHead, {
          state: prepared.preMergeCi?.state ?? "unknown",
          head: preparedHead,
          evidence: prepared.preMergeCi?.evidence ?? "missing",
          checks: [],
        }),
        { key },
      );
      const reviewAfterPrepareRunId = yield* childRunId("review-after-prepare", key);
      childRuns.push(childRun("review-after-prepare", "pr-review", reviewAfterPrepareRunId, ended.outcome));
      const terminal = childTerminal(ended.outcome, ended.value, (value) => typeof value?.outcome === "string");
      if (!terminal.canContinue) {
        blockers.push(...terminal.reasons.map((reason) => `review-after-prepare:${reason}`));
        yield* persist("prepare-review-failed", {
          stage: "approve",
          reviewRun: reviewAfterPrepareRunId,
          reviewedHead: preparedHead,
          blockers,
        });
        return finish({
          outcome: "blocked",
          stage: "approve",
          summary: "Preparation moved the head and the new independent review did not complete.",
          rationale: ended.reason ?? terminal.reasons.join(", "),
          nextAction: "Resolve the review limitation, then run again.",
        });
      }
      reviewValue = ended.value;
      reviewRun = reviewAfterPrepareRunId;
      reviewed.review = {
        run: reviewAfterPrepareRunId,
        outcome: String(ended.value.outcome ?? ""),
        approvedHead: String(ended.value.snapshot?.head ?? preparedHead),
        findings: Array.isArray(ended.value.findings) ? ended.value.findings : [],
        requirements: Array.isArray(ended.value.verifiedRequirements) ? ended.value.verifiedRequirements : [],
      };
      limitations.push("Preparation moved the head; a new independent review was required and run.");
      yield* persist("approve-review", {
        stage: "approve",
        reviewRun: reviewAfterPrepareRunId,
        reviewedHead: preparedHead,
        reviewOutcome: String(ended.value.outcome ?? "") || null,
      });
    }

    const revalidated = yield* step(
      "approve",
      {
        returns: Schema.Struct({
          head: Schema.String,
          base: Schema.String,
          baseBranch: Schema.String,
          ci: CiSchema,
          implementationPhase: Schema.NullOr(Schema.String),
          fromRecord: Schema.Unknown,
          fromResult: Schema.NullOr(Schema.Unknown),
        }),
      },
      Effect.gen(function* () {
        const read = yield* io(() => readPullRequest(payload.repository, deliveryPr.number));
        const head = String(read.pullRequest?.headRefOid ?? preparedHead);
        const baseBranch = String(read.pullRequest?.baseRefName ?? deliveryPr.baseBranch);
        const body = String(read.pullRequest?.body ?? deliveryPr.body);
        const currentSnapshot = snapshotFor(head);
        const ci = yield* observeCiStep(
          payload,
          { number: deliveryPr.number, head, baseBranch },
          { ciTimeoutMinutes },
        );
        const record = Option.getOrUndefined(
          yield* store.entry(reviewKey(payload.repository, deliveryPr.number, head), Schema.Unknown).get,
        );
        return {
          head,
          base: currentSnapshot.base,
          baseBranch,
          ci,
          implementationPhase: parsePrMarker(body)?.phase ?? null,
          fromRecord: approvalFromRecord(record, currentSnapshot),
          fromResult: reviewValue ? approvalFromResult(reviewValue, currentSnapshot) : null,
        };
      }),
    );

    const recordApprovalRead = revalidated.fromRecord as any;
    const resultApprovalRead = revalidated.fromResult as any;
    // The persisted record for the exact head is the authority. A transport
    // result is accepted only when the record is missing for that head and the
    // result itself revalidates to the same snapshot.
    approval =
      recordApprovalRead?.approved || !resultApprovalRead?.approved
        ? recordApprovalRead
        : resultApprovalRead;

    reviewed.ci = {
      state: revalidated.ci.state,
      head: revalidated.ci.head,
      evidence: revalidated.ci.evidence,
    };
    reviewed.review = {
      ...reviewed.review,
      approvedHead: approval.approved ? String(approval.snapshot?.head ?? revalidated.head) : revalidated.head,
      outcome: String(approval.outcome ?? reviewed.review.outcome ?? ""),
    };
    reviewed.implementation = {
      ...reviewed.implementation,
      head: revalidated.head,
      readyForReview:
        reviewed.implementation.readyForReview || revalidated.implementationPhase === "ready",
    };

    if (!approval.approved) {
      blockers.push(...approval.blockers.map((blocker: string) => `approval:${blocker}`));
      yield* persist("approval-rejected", { stage: "approve", blockers });
      return finish({
        outcome: "blocked",
        stage: "approve",
        summary: "No review approval exists for the exact prepared head, so delivery cannot proceed.",
        rationale: `Approval check failed: ${approval.blockers.join(", ") || "no approval"}.`,
        nextAction: "Review the exact prepared head again; an approval for a superseded head is not evidence.",
      });
    }

    yield* persist("approved", { stage: "merge", reviewedHead: revalidated.head, reviewOutcome: "approved" });

    const mergeAllowed = mergePlan({
      authorized: state.mode === "merge",
      outcome: null,
      approval,
      currentHead: revalidated.head,
      ciPassing: ciEvidence(revalidated.ci, revalidated.head).passing,
      implementationPhase: revalidated.implementationPhase,
      unresolvedFindings: blockingFindings(reviewValue?.findings),
    });

    // ---------------------------------------------------------- review-only
    if (state.mode === "review-only") {
      yield* persist("review-only", { stage: "done" });
      return finish({
        outcome: "reviewed",
        stage: "done",
        summary: `Issue #${payload.issue} is reviewed and approved at ${revalidated.head.slice(0, 10)}; the default is review-only, so nothing was merged.`,
        rationale: "Merge is authorized only by merge.authorize=true together with merge.mode=authorized.",
        nextAction: "Run again with merge.authorize=true and merge.mode=authorized to merge the approved head.",
        extraBlockers: mergeAllowed.allowed
          ? []
          : mergeAllowed.blockers.filter((blocker) => blocker !== "merge-not-authorized"),
      });
    }

    // ---------------------------------------------------------------- merge
    if (!mergeAllowed.allowed) {
      blockers.push(...mergeAllowed.blockers);
      yield* persist("merge-blocked", { stage: "merge", blockers });
      return finish({
        outcome: "blocked",
        stage: "merge",
        summary: `The merge gate refused the candidate: ${mergeAllowed.blockers.join(", ")}.`,
        rationale:
          "The merge gate requires authorization, an approval for the exact head, green CI and no unresolved blocking finding.",
        nextAction: "Resolve the merge blockers, then run again; the approved head must not move.",
        extraBlockers: mergeAllowed.blockers,
      });
    }

    const mergeKey = childKey("merge");
    const merged = yield* invoke(
      "merge",
      mergeWorkflow,
      {
        project: payload.project,
        repository: payload.repository,
        pullRequest: deliveryPr.number,
        expectedHead: revalidated.head,
        verification: payload.verification,
        worktree: prepared.worktree ?? undefined,
        issues: [{ url: issueUrl, completes: true }],
        budgets: {
          ciPollSeconds,
          ciTimeoutMinutes,
          postMergeTimeoutMinutes: Math.max(ciTimeoutMinutes, 35),
          maxMinutes: Math.max(reviewMinutes, 30),
        },
        cleanup: {
          deleteRemoteBranch: payload.merge?.deleteRemoteBranch === true,
          removeWorktree: false,
          removeAdopted: false,
        },
        comment: { onIssues: false },
        method: payload.merge?.method,
      },
      { key: mergeKey },
    );
    const mergeRunId = yield* childRunId("merge", mergeKey);
    childRuns.push(childRun("merge", "pr-merge", mergeRunId, merged.outcome));
    if (merged.outcome !== "completed") {
      blockers.push(`merge:${merged.outcome}`);
      yield* persist("merge-failed", { stage: "merge", mergeRun: mergeRunId, blockers });
      return finish({
        outcome: "blocked",
        stage: "merge",
        summary: `pr-merge did not complete: ${merged.reason ?? merged.outcome}.`,
        rationale: "A merge that did not complete delivered nothing.",
        nextAction: "Inspect the pr-merge run; the approval is still bound to the same head.",
        merge: { run: mergeRunId, status: "not-merged", mergeCommit: null, validated: false },
        verification: { integrated: false, state: "unknown", note: "merge did not complete" },
      });
    }

    const value = merged.value as any;
    const staleApproval = (value.blockers ?? []).includes("head-changed");
    const postMergeState = String(value.postMergeCi?.state ?? "unknown");
    const integrated =
      value.delivery === "merged-validated" && value.validated === true && postMergeState === "passing";
    yield* persist(integrated ? "delivered" : "undelivered", {
      stage: "verify",
      mergeRun: mergeRunId,
      reviewedHead: revalidated.head,
      blockers: [...new Set(blockers)],
    });

    const verdict = deliveryVerdict({
      mode: state.mode,
      triageTerminal: null,
      decompositionRequired: false,
      humanDecisionRequired: false,
      budgetExhausted: value.status === "budget-exhausted",
      implementationAccepted: true,
      reviewOutcome: "approved",
      approved: true,
      merged: !staleApproval && Boolean(value.mergeCommit),
      staleApproval,
      mergeDelivery: String(value.delivery ?? ""),
      integratedVerification: integrated,
      blockers: [...new Set(blockers)],
    });

    return finish({
      outcome: verdict.outcome,
      stage: "verify",
      summary: integrated
        ? `Delivered issue #${payload.issue}: merged ${String(value.mergeCommit ?? "").slice(0, 10)} with green integrated verification.`
        : staleApproval
          ? "The merge was refused because the head moved after approval; nothing was delivered."
          : `PR #${deliveryPr.number} is ${String(value.status ?? "unknown")}; integrated verification is ${postMergeState}, so the issue is not delivered.`,
      rationale: verdict.reasons.join("; "),
      nextAction: integrated
        ? "None: the issue is delivered and verified. Close it only if its promise is fully met."
        : "Verify the integrated commit; a merge with failed or unverified integrated CI is not a delivery.",
      extraBlockers: integrated
        ? []
        : staleApproval
          ? ["merge-rejected-a-stale-approval"]
          : [
              postMergeState === "failing" ? "post-merge-ci-failed" : "post-merge-ci-unverified",
              ...(value.blockers ?? []).map(String),
            ],
      merge: {
        run: mergeRunId,
        status: staleApproval ? "rejected-head-changed" : String(value.status ?? "unknown"),
        mergeCommit: value.mergeCommit ?? null,
        validated: value.validated === true,
      },
      verification: { integrated, state: postMergeState, note: String(value.summary ?? "") },
    });
  }),
);

export default issueDeliveryWorkflow;
