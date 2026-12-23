/** What becomes of the conversations of a run's agents when its attempt ends. */
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import type { AgentStreamItemUpsertInput } from "@domains/agents";
import { sweepControlPlane } from "../maintenance";
import type { ControlPlaneError } from "../../platform/schemas";
import { cancelRun, terminateRun } from "../../features/runs/run-control";
import { resumeRun } from "../../features/runs/use-cases";
import { deregisterWorker } from "../../features/workers/use-cases";
import { failed, later, t, useWorkflowTest } from "./testing";

useWorkflowTest();

const stream = (item: Partial<AgentStreamItemUpsertInput>) =>
  t.deps.agentTranscripts.upsertStreamItem("r1", { sessionId: "draft", stageId: "draft", itemType: "message_delta", ...item });
const statuses = Effect.fnUntraced(function* () {
  const items = yield* t.deps.agentTranscripts.listStreamItems("r1");
  const sessions = yield* t.deps.agentSessions.list("r1");
  return {
    items: Object.fromEntries(items.map(({ id, status, detail_text }) => [id, `${status}: ${detail_text}`])),
    sessions: Object.fromEntries(sessions.map(({ session_id, status }) => [session_id, status])),
  };
});

/** An agent in the middle of an answer. */
const answering = Effect.fnUntraced(function* (executionTimeoutSec?: number) {
  yield* t.deps.queueAndon.pushBatch("default", { factoryId: "fac", executionTimeoutSec, items: [{ runId: "r1", title: "r1", payloadJson: "{}" }] });
  const run = yield* t.take("r1");
  const session = { runId: "r1", stageId: "draft", protocol: "claude-agent-rpc", providerId: "claude", nativeSessionId: "n1" } as const;
  yield* t.deps.agentSessions.upsert({ ...session, sessionId: "plan", status: "completed" });
  yield* t.deps.agentSessions.upsert({ ...session, sessionId: "draft", status: "active" });
  yield* stream({ itemId: "tool", itemType: "command_execution", status: "completed", detailText: "all green" });
  yield* stream({ itemId: "words", status: "inProgress", detailText: "Tea is" });
  yield* stream({ itemId: "silent", status: "inProgress" });
  return run;
});
type Attempt = Effect.Success<ReturnType<typeof answering>>;

const CUT_SHORT = "Cut short: the attempt ended first.";
const sweepAfter = (ms: number) =>
  Effect.suspend(() => {
    later(ms);
    return Effect.asVoid(sweepControlPlane(t.deps, new Date()));
  });

const WAYS: ReadonlyArray<{ readonly way: string; readonly status: string; readonly timeoutSec?: number; readonly end: (run: Attempt) => Effect.Effect<void, ControlPlaneError> }> = [
  { way: "its workflow returns", status: "passed", end: (run) => Effect.asVoid(run.finish()) },
  { way: "its workflow fails", status: "failed", end: (run) => Effect.asVoid(run.finish(failed("bad_key"))) },
  { way: "the worker puts it down for another", status: "queued", end: (run) => Effect.asVoid(run.elsewhere("draft", [])) },
  { way: "the worker goes away", status: "queued", end: () => Effect.asVoid(deregisterWorker.run(t.deps, { workerId: "w1" })) },
  { way: "the worker stops answering", status: "queued", end: () => sweepAfter(3_600_000) },
  { way: "it takes too long", status: "timed_out", timeoutSec: 60, end: () => sweepAfter(61_000) },
  { way: "it is terminated", status: "terminated", end: () => Effect.asVoid(terminateRun.run(t.deps, { runId: "r1", actor: "alice", reason: "stop" })) },
  {
    way: "it is cancelled",
    status: "cancelled",
    end: (run) => Effect.asVoid(Effect.andThen(cancelRun.run(t.deps, { runId: "r1", actor: "alice", reason: "stop" }), run.elsewhere("draft", []))),
  },
];

describe("what an agent still wrote when the attempt ended", () => {
  // The workbench went on showing an answer being written, though nobody wrote it any more.
  // @spec INV-DISPATCH-064
  it.each(WAYS)("is marked as cut short when $way", ({ status, timeoutSec, end }) => Effect.runPromise(Effect.gen(function* () {
    const run = yield* answering(timeoutSec);
    yield* end(run);
    expect(t.runRow("r1").status).toBe(status);
    expect(yield* statuses()).toEqual({
      items: { tool: "completed: all green", words: `failed: Tea is\n\n${CUT_SHORT}`, silent: `failed: ${CUT_SHORT}` },
      sessions: { plan: "completed", draft: "paused" },
    });
  })));

  // @spec INV-DISPATCH-064
  it("is left alone while the attempt goes on, as is the conversation a person has resumed", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* answering();
    yield* run.step("title");
    expect((yield* statuses()).items).toMatchObject({ words: "inProgress: Tea is" });
    yield* run.finish(failed("bad_key"));
    yield* resumeRun.run(t.deps, { runId: "r1", prompt: "Shorter", sessionId: "draft" });
    yield* t.take("r1");
    expect((yield* statuses()).sessions).toEqual({ plan: "completed", draft: "active" });
  })));

  // A step may give up one of its questions, such as the slower of two, and have the other answered.
  it("is not what an operator goes on with when the step has a later answer", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* answering();
    later(1000);
    yield* t.deps.agentSessions.upsert({ sessionId: "second", runId: "r1", stageId: "draft", protocol: "claude-agent-rpc", providerId: "claude", nativeSessionId: "n2", status: "completed" });
    yield* run.step("draft");
    later(1000);
    yield* run.finish(failed("bad_key"));
    expect((yield* resumeRun.run(t.deps, { runId: "r1", prompt: "Shorter", fromStage: "draft" })).sessionId).toBe("second");
  })));
});

// Its workflow has nothing left to answer with, whatever its score came to.
// @spec INV-DISPATCH-065
it("closes an operator's message when the workflow returned and the run missed its pass mark", () => Effect.runPromise(Effect.gen(function* () {
  yield* t.push("r1");
  const run = yield* t.take("r1");
  yield* t.deps.agentTranscripts.recordMessage("r1", { sessionId: "draft", stageId: "draft", role: "user", contentText: "Shorter, please" });
  yield* run.judge("judge", 40);
  expect(yield* run.finish()).toBe("failed");
  expect((yield* t.deps.agentTranscripts.listMessages("r1")).map(({ role }) => role)).toEqual(["user", "system"]);
})));
