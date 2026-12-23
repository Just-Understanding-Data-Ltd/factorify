/**
 * Runs: one run's detail and hierarchy, what a review page shows of it, its sub-workflows,
 * Temporal-style activities and attachments, and resuming or forking it from a step. Workers record
 * activities; an operator spawns children, uploads attachments and resumes.
 */
import { Effect } from "effect";
import type { RunActivity } from "@factorify/factory-runs";
import type { ReviewSubject } from "@factorify/sdk/protocol";
import type { ExecutionRepo } from "../db/execution-repo";
import { diagnoseRun as diagnose } from "../diagnosis/run-diagnosis";
import { waitingReviews } from "../diagnosis/waiting-reviews";
import { RunActivityUpsertInputSchema } from "../schemas-execution";
import type { ControlPlaneError } from "../schemas";
import { type ControlPlaneDeps, decodeUseCaseInput, fromDomainError, positiveWholeNumber, refuse, useCase } from "../use-case";
import * as contract from "../catalog/runs";
import { RunIdInput } from "../catalog/runs";

const noSuchRun = (runId: string): ControlPlaneError => refuse("not_found", `Run "${runId}" not found`);

/** The run, or not_found: every run route answers 404 for a run that does not exist. */
export const requireRun = (execRepo: ExecutionRepo, runId: string) =>
  execRepo.getRun(runId).pipe(Effect.flatMap((run) => (run ? Effect.succeed(run) : Effect.fail(noSuchRun(runId)))));

/**
 * A use-case precondition for routes that write to a run: a missing run answers 404 before the
 * body is validated, as these routes always have.
 */
export const runMustExist = (deps: Pick<ControlPlaneDeps, "execRepo">, raw: object): Effect.Effect<void, ControlPlaneError> =>
  decodeUseCaseInput("runs", RunIdInput, raw).pipe(
    Effect.flatMap(({ runId }) => requireRun(deps.execRepo, runId)),
    Effect.asVoid,
  );

/** A transcript filter from optional query values; an empty value filters nothing. */
export const transcriptFilter = (input: {
  readonly sessionId?: string | undefined;
  readonly stageId?: string | undefined;
}): { readonly sessionId?: string; readonly stageId?: string } => ({
  ...(input.sessionId ? { sessionId: input.sessionId } : {}),
  ...(input.stageId ? { stageId: input.stageId } : {}),
});

const groupActivitiesByStage = (
  activities: ReadonlyArray<RunActivity>,
): Readonly<Record<string, ReadonlyArray<RunActivity>>> => {
  const grouped: Record<string, Array<RunActivity>> = {};
  for (const activity of activities) (grouped[activity.stage_id] ??= []).push(activity);
  return grouped;
};

const activityEventType = (status: typeof RunActivityUpsertInputSchema.Type.status) =>
  status === "scheduled"
    ? "activity_scheduled"
    : status === "running"
      ? "activity_started"
      : status === "completed"
        ? "activity_completed"
        : "activity_failed";

export const getRun = useCase({
  ...contract.getRun,
  deps: [
    "execRepo",
    "runMetrics",
    "agentSessions",
    "runSpans",
    "instrumentation",
    "runHierarchy",
    "agentTranscripts",
    "runArtifacts",
  ],
  run: (deps, { runId }) =>
    Effect.gen(function* () {
      const run = yield* requireRun(deps.execRepo, runId);
      const artifacts = yield* deps.runArtifacts.listForRun(runId).pipe(Effect.mapError(fromDomainError));
      const metrics = yield* deps.runMetrics.listForRun(runId).pipe(Effect.mapError(fromDomainError));
      const sessions = yield* deps.agentSessions.list(runId).pipe(Effect.mapError(fromDomainError));
      const spans = yield* deps.runSpans.listForRun(runId).pipe(Effect.mapError(fromDomainError));
      const { events } = yield* deps.instrumentation.listEventsKeyset({ runId, limit: 200 });
      const childCount = yield* deps.runHierarchy.countDirectChildren(runId).pipe(Effect.mapError(fromDomainError));
      const activities = yield* deps.runHierarchy.listActivities(runId).pipe(Effect.mapError(fromDomainError));
      const messages = yield* deps.agentTranscripts.listMessages(runId).pipe(Effect.mapError(fromDomainError));
      return { run, childCount, artifacts, metrics, sessions, spans, events, activities, messages };
    }),
});

export const getRunHierarchy = useCase({
  ...contract.getRunHierarchy,
  deps: [
    "execRepo",
    "agentSessions",
    "workflowViews",
    "runSpans",
    "instrumentation",
    "runHierarchy",
    "agentTranscripts",
    "workflow",
  ],
  run: (deps, { runId, eventLimit, sessionId }) =>
    Effect.gen(function* () {
      const run = yield* requireRun(deps.execRepo, runId);
      const limit = Math.max(10, Math.min(1000, positiveWholeNumber(eventLimit, 500)));
      const filter = transcriptFilter({ sessionId });
      const breadcrumb = yield* deps.runHierarchy.breadcrumb(runId).pipe(Effect.mapError(fromDomainError));
      const childrenTree = yield* deps.runHierarchy.childrenTree(runId).pipe(Effect.mapError(fromDomainError));
      const activities = yield* deps.runHierarchy.listActivities(runId).pipe(Effect.mapError(fromDomainError));
      const journal = yield* deps.workflow.listJournalForRun(runId);
      const spans = yield* deps.runSpans.listForRun(runId).pipe(Effect.mapError(fromDomainError));
      const { events } = yield* deps.instrumentation.listEventsKeyset({ runId, limit });
      const sessions = yield* deps.agentSessions.list(runId).pipe(Effect.mapError(fromDomainError));
      const agentThread = yield* deps.agentTranscripts.listMessages(runId, filter).pipe(Effect.mapError(fromDomainError));
      const streamItems = yield* deps.agentTranscripts.listStreamItems(runId, filter).pipe(Effect.mapError(fromDomainError));
      const signals = yield* deps.workflow.listSignalsForRun(runId);
      const workflowViewConfig = yield* deps.workflowViews.get(run.factory_id).pipe(Effect.mapError(fromDomainError));
      const attachments = yield* deps.runHierarchy.listAttachments(runId).pipe(Effect.mapError(fromDomainError));
      const pending = yield* deps.workflow.listPendingApprovals();
      return {
        run,
        breadcrumb,
        childrenTree,
        journal,
        activities,
        activitiesByStage: groupActivitiesByStage(activities),
        spans,
        events,
        sessions,
        agentThread,
        streamItems,
        signals,
        workflowViewConfig,
        attachments,
        pendingApprovals: pending.filter((approval) => approval.run_id === runId),
      };
    }),
});

export const listRunEntries = useCase({
  ...contract.listRunEntries,
  deps: ["execRepo", "workflow"],
  run: (deps, { runId }) =>
    requireRun(deps.execRepo, runId).pipe(
      Effect.andThen(deps.workflow.listEntriesForRun(runId)),
      Effect.map((entries) => ({ entries })),
    ),
});

/** Annotations a review page is given: more than anyone writes about one run. */
const MOST_ANNOTATIONS = 200;

export const reviewRun = useCase({
  ...contract.reviewRun,
  deps: ["runReviews", "runComparisons", "annotations", "reviewSettings"],
  run: (deps, { runId }): Effect.Effect<ReviewSubject, ControlPlaneError> =>
    Effect.gen(function* () {
      const subject = yield* deps.runReviews.subject(runId);
      if (!subject) return yield* noSuchRun(runId);
      const { annotations } = yield* deps.annotations.list({ runId }, { limit: MOST_ANNOTATIONS });
      return { ...subject, ...(yield* deps.runComparisons.others(runId)), annotations, settings: yield* deps.reviewSettings.get(subject.run.factoryId) };
    }).pipe(Effect.mapError(fromDomainError)),
});

export const diagnoseRun = useCase({
  ...contract.diagnoseRun,
  deps: ["db", "configStore", "execRepo", "workerRegistry", "instrumentation"],
  run: (deps, { runId }) => requireRun(deps.execRepo, runId).pipe(Effect.flatMap((run) => diagnose(deps, run))),
});

export const listWaitingReviews = useCase({
  ...contract.listWaitingReviews,
  deps: ["db", "execRepo", "workflow"],
  run: (deps, { factoryId }) => waitingReviews(deps, factoryId),
});

export const spawnChildRun = useCase({
  ...contract.spawnChildRun,
  deps: ["queueAndon"],
  run: (deps, { parentRunId, ...child }) =>
    deps.queueAndon.spawnChildWorkflow(parentRunId, child).pipe(Effect.map((out) => ({ ok: true as const, ...out }))),
});

export const listRunActivities = useCase({
  ...contract.listRunActivities,
  deps: ["runHierarchy"],
  run: (deps, { runId, stageId }) =>
    deps.runHierarchy.listActivities(runId, stageId).pipe(
      Effect.mapError(fromDomainError),
      Effect.map((activities) => ({ runId, activities, activitiesByStage: groupActivitiesByStage(activities) })),
    ),
});

export const recordRunActivity = useCase({
  ...contract.recordRunActivity,
  deps: ["execRepo", "runHierarchy", "instrumentation", "bus"],
  precondition: runMustExist,
  run: (deps, { runId, ...input }) =>
    Effect.gen(function* () {
      const run = yield* requireRun(deps.execRepo, runId);
      // Only the worker holding the run's lease for the attempt it names may record (INV-DUR-028).
      const activity = yield* deps.runHierarchy
        .upsertActivity(runId, input, { workerId: input.workerId, attempt: input.attempt })
        .pipe(Effect.mapError(fromDomainError));
      yield* deps.instrumentation.emit({
        eventType: activityEventType(input.status),
        actor: `worker:${input.workerId}`,
        runId,
        factoryId: run.factory_id,
        stageId: input.stageId,
        workerId: input.workerId,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        payload: {
          activityId: activity.id,
          activityName: activity.activity_name,
          activityKind: activity.activity_kind,
          attempt: activity.attempt,
          status: activity.status,
        },
      });
      deps.bus.emit("run.activity", { runId, activityId: activity.id, status: activity.status });
      return { ok: true as const, activity };
    }),
});

export const listRunAttachments = useCase({
  ...contract.listRunAttachments,
  deps: ["execRepo", "runHierarchy"],
  run: (deps, { runId }) =>
    Effect.gen(function* () {
      yield* requireRun(deps.execRepo, runId);
      const rows = yield* deps.runHierarchy.listAttachments(runId).pipe(Effect.mapError(fromDomainError));
      return {
        runId,
        attachments: rows.map((row) => ({
          artifactId: row.id,
          runId: row.run_id,
          filename: row.filename,
          mimeType: row.mime_type,
          bytes: row.bytes,
          sha256: row.sha256,
          backend: row.backend,
          mediaUrl: `/v1/artifacts/${encodeURIComponent(runId)}/${encodeURIComponent(row.filename)}`,
          createdAt: row.created_at,
        })),
      };
    }),
});

/** A stored attachment, as the upload transport hands it over. */
interface RunAttachmentUpload {
  readonly artifactId: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly backend: string;
  readonly storageKey: string;
  readonly uri: string;
  readonly sha256: string;
  readonly bytes: number;
}

/**
 * Upload an attachment to a run. The body is a binary stream, so the transport stores the file
 * (`store`) and this records it: the run must exist before anything is read or stored.
 */
export const uploadRunAttachment = <A extends RunAttachmentUpload>(
  deps: Pick<ControlPlaneDeps, "execRepo" | "runArtifacts" | "instrumentation">,
  runId: string,
  store: Effect.Effect<A, ControlPlaneError>,
): Effect.Effect<{ readonly ok: true; readonly attachment: A }, ControlPlaneError> =>
  Effect.gen(function* () {
    const run = yield* requireRun(deps.execRepo, runId);
    const uploaded = yield* store;
    yield* deps.runArtifacts
      .record({
        id: uploaded.artifactId,
        runId,
        filename: uploaded.filename,
        mimeType: uploaded.mimeType,
        backend: uploaded.backend,
        storageKey: uploaded.storageKey,
        uri: uploaded.uri,
        sha256: uploaded.sha256,
        bytes: uploaded.bytes,
        retentionClass: "attachment",
      })
      .pipe(Effect.mapError(fromDomainError));
    yield* deps.instrumentation.emit({
      eventType: "attachment_uploaded",
      actor: "operator",
      runId,
      factoryId: run.factory_id,
      payload: {
        artifactId: uploaded.artifactId,
        mimeType: uploaded.mimeType,
        bytes: uploaded.bytes,
        backend: uploaded.backend,
      },
    });
    return { ok: true as const, attachment: uploaded };
  });

export const resumeRun = useCase({
  ...contract.resumeRun,
  deps: ["workflow", "enterpriseRepo", "instrumentation", "bus"],
  run: (deps, { runId, ...body }) =>
    Effect.gen(function* () {
      const invalidateDownstream = body.invalidateDownstream ?? true;
      const { resetEvents, ...out } = yield* deps.workflow.resumeRunFromStage({
        runId,
        ...(body.fromStage === undefined ? {} : { fromStage: body.fromStage }),
        invalidateDownstream,
        ...(body.note ? { note: body.note } : {}),
        ...(body.mode ? { mode: body.mode } : {}),
        ...(body.prompt ? { prompt: body.prompt } : {}),
        ...(body.attachmentIds ? { attachmentIds: body.attachmentIds } : {}),
        ...(body.sessionId ? { sessionId: body.sessionId } : {}),
        ...(body.forkFromTurn !== undefined ? { forkFromTurn: body.forkFromTurn } : {}),
        ...(body.protocol ? { protocol: body.protocol } : {}),
        ...(body.providerId ? { providerId: body.providerId } : {}),
      });
      // The reset's run_reset event, and any child run it cancelled, committed with it; announce them to live subscribers.
      for (const event of resetEvents) deps.instrumentation.announce(event);
      yield* deps.enterpriseRepo.recordAudit({
        actor: "operator",
        action: out.mode === "fork" ? "run.session_forked_and_resumed" : "run.resumed",
        resourceType: "run",
        resourceId: runId,
        detail: {
          fromStage: out.fromStage,
          mode: out.mode,
          sessionId: out.sessionId,
          attachmentCount: out.attachmentCount,
          invalidateDownstream,
        },
      });
      if (out.mode === "fork" && out.sessionId) {
        yield* deps.instrumentation.emit({
          eventType: "session_forked",
          actor: "operator",
          runId,
          stageId: out.fromStage,
          sessionId: out.sessionId,
          payload: { parentSessionId: out.parentSessionId, attachmentCount: out.attachmentCount },
        });
      }
      if (out.messageId) {
        deps.bus.emit("run.message", {
          runId,
          sessionId: out.sessionId ?? "",
          stageId: out.fromStage,
          messageId: out.messageId,
          role: "user",
        });
      }
      deps.bus.emit("run.resumed", { runId, fromStage: out.fromStage, mode: out.mode, sessionId: out.sessionId });
      return { ok: true as const, ...out };
    }),
});

export const runUseCases = [
  getRun,
  getRunHierarchy,
  listRunEntries,
  reviewRun,
  diagnoseRun,
  listWaitingReviews,
  spawnChildRun,
  listRunActivities,
  recordRunActivity,
  listRunAttachments,
  resumeRun,
] as const;
