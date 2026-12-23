/**
 * Runs: one run's detail and hierarchy, what a review page shows of it, its sub-workflows,
 * Temporal-style activities and attachments, and resuming or forking it from a step. Workers record
 * activities; an operator spawns children, uploads attachments and resumes.
 */
import { Effect } from "effect";
import { artifactUrl, firstDivergence, type RunActivity } from "@domains/factory-runs";
import { newHexId } from "@factorify/runtime";
import type { ReviewSubject } from "@factorify/sdk/protocol";
import { storeRunBytes } from "../../workflows/artifacts";
import { diagnoseRun as diagnose } from "../../workflows/diagnosis/run-diagnosis";
import { waitingReviews } from "../../workflows/diagnosis/waiting-reviews";
import type { ControlPlaneError } from "../../platform/schemas";
import { type ControlPlaneDeps, refuse, useCase } from "../../platform/use-case";
import { resumeRunFromStage } from "../../workflows/workflow-engine";
import * as contract from "./contract";

const groupActivitiesByStage = (
  activities: ReadonlyArray<RunActivity>,
): Readonly<Record<string, ReadonlyArray<RunActivity>>> => {
  const grouped: Record<string, Array<RunActivity>> = {};
  for (const activity of activities) (grouped[activity.stage_id] ??= []).push(activity);
  return grouped;
};

export const getRun = useCase({
  ...contract.getRun,
  deps: [
    "dispatch",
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
      const run = yield* deps.dispatch.requireRun(runId);
      const artifacts = yield* deps.runArtifacts.listForRun(runId);
      const metrics = yield* deps.runMetrics.listForRun(runId);
      const sessions = yield* deps.agentSessions.list(runId);
      const spans = yield* deps.runSpans.listForRun(runId);
      const { events } = yield* deps.instrumentation.listEventsKeyset({ runId, limit: 200 });
      const childCount = yield* deps.runHierarchy.countDirectChildren(runId);
      const activities = yield* deps.runHierarchy.listActivities(runId);
      const messages = yield* deps.agentTranscripts.listMessages(runId);
      return { run, childCount, artifacts, metrics, sessions, spans, events, activities, messages };
    }),
});

export const getRunHierarchy = useCase({
  ...contract.getRunHierarchy,
  deps: [
    "db",
    "dispatch",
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
      const run = yield* deps.dispatch.requireRun(runId);
      const limit = Math.max(10, Math.min(1000, eventLimit));
      const filter = { sessionId };
      const breadcrumb = yield* deps.runHierarchy.breadcrumb(runId);
      const childrenTree = yield* deps.runHierarchy.childrenTree(runId);
      const activities = yield* deps.runHierarchy.listActivities(runId);
      const journal = yield* deps.workflow.listJournalForRun(runId);
      const spans = yield* deps.runSpans.listForRun(runId);
      const { events, hasMore: moreEvents } = yield* deps.instrumentation.listEventsKeyset({ runId, limit });
      const diverged = firstDivergence(deps.db.orm, runId);
      const sessions = yield* deps.agentSessions.list(runId);
      const agentThread = yield* deps.agentTranscripts.listMessages(runId, filter);
      const streamItems = yield* deps.agentTranscripts.listStreamItems(runId, filter);
      const signals = yield* deps.workflow.listSignalsForRun(runId);
      const workflowViewConfig = yield* deps.workflowViews.get(run.factory_id);
      const attachments = yield* deps.runHierarchy.listAttachments(runId);
      const pendingApprovals = yield* deps.workflow.listPendingApprovals(runId);
      return {
        run,
        breadcrumb,
        childrenTree,
        journal,
        activities,
        activitiesByStage: groupActivitiesByStage(activities),
        spans,
        events,
        moreEvents,
        ...(diverged ? { diverged } : {}),
        sessions,
        agentThread,
        streamItems,
        signals,
        workflowViewConfig,
        attachments,
        pendingApprovals,
      };
    }),
});

export const listRunEntries = useCase({
  ...contract.listRunEntries,
  deps: ["dispatch", "workflow"],
  run: (deps, { runId }) =>
    deps.dispatch.requireRun(runId).pipe(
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
      if (!subject) return yield* refuse("not_found", `Run "${runId}" not found`);
      const { annotations } = yield* deps.annotations.list({ runId }, { limit: MOST_ANNOTATIONS });
      return { ...subject, ...(yield* deps.runComparisons.others(runId)), annotations, settings: yield* deps.reviewSettings.get(subject.run.factoryId) };
    }),
});

export const diagnoseRun = useCase({
  ...contract.diagnoseRun,
  deps: ["db", "configStore", "dispatch", "workerRegistry", "instrumentation"],
  run: (deps, { runId }) => deps.dispatch.requireRun(runId).pipe(Effect.flatMap((run) => diagnose(deps, run))),
});

export const listWaitingReviews = useCase({
  ...contract.listWaitingReviews,
  deps: ["db", "dispatch", "workflow"],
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
    deps.runHierarchy
      .listActivities(runId, stageId)
      .pipe(Effect.map((activities) => ({ runId, activities, activitiesByStage: groupActivitiesByStage(activities) }))),
});

export const listRunAttachments = useCase({
  ...contract.listRunAttachments,
  deps: ["dispatch", "runHierarchy"],
  run: (deps, { runId }) =>
    Effect.gen(function* () {
      yield* deps.dispatch.requireRun(runId);
      const rows = yield* deps.runHierarchy.listAttachments(runId);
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
          mediaUrl: artifactUrl(runId, row.filename),
          createdAt: row.created_at,
        })),
      };
    }),
});

/**
 * Attach a file to a run. The body is a binary stream, which only the transport can `read`: the run
 * must exist before any of it is read or stored.
 */
export const uploadRunAttachment = (
  deps: Pick<ControlPlaneDeps, "dispatch" | "runArtifacts" | "instrumentation" | "artifactsRoot" | "r2Config">,
  runId: string,
  read: Effect.Effect<{ readonly originalFilename: string; readonly mimeType: string; readonly body: Buffer }, ControlPlaneError>,
) =>
  Effect.gen(function* () {
    const run = yield* deps.dispatch.requireRun(runId);
    const { originalFilename, mimeType, body } = yield* read;
    const artifactId = newHexId("art");
    const filename = `${newHexId("att")}-${originalFilename}`;
    const stored = yield* storeRunBytes(deps, { runId, folder: "attachments", name: filename, body, mimeType });
    yield* deps.runArtifacts.record({ id: artifactId, runId, filename, ...stored, retentionClass: "attachment" });
    yield* deps.instrumentation.emit({
      eventType: "attachment_uploaded",
      actor: "operator",
      runId,
      factoryId: run.factory_id,
      payload: { artifactId, mimeType, bytes: stored.bytes, backend: stored.backend },
    });
    return { ok: true as const, attachment: { artifactId, runId, filename, originalFilename, ...stored, mediaUrl: artifactUrl(runId, filename) } };
  });

export const resumeRun = useCase({
  ...contract.resumeRun,
  deps: ["db", "auditLog", "instrumentation", "bus"],
  run: (deps, { runId, ...body }) =>
    Effect.gen(function* () {
      const invalidateDownstream = body.invalidateDownstream ?? true;
      const { resetEvents, ...out } = yield* resumeRunFromStage(deps.db.orm, { runId, ...body, invalidateDownstream });
      // The reset's run_reset event, and any child run it cancelled, committed with it; announce them to live subscribers.
      for (const event of resetEvents) deps.instrumentation.announce(event);
      yield* deps.auditLog.record({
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
  listRunAttachments,
  resumeRun,
] as const;
