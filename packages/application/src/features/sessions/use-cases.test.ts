import { expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { openFactoryTestDeps } from "../../workflows/run-workflow/testing";
import { createSchedule, triggerSchedule } from "../schedules/use-cases";
import * as contract from "./contract";
import { listSessions, upsertSession } from "./use-cases";

const answers = Schema.decodeUnknownEffect(contract.listSessions.output);

const oneSession = () => Effect.gen(function* () {
  const { deps } = yield* openFactoryTestDeps();
  const { schedule } = yield* createSchedule.run(deps, { name: "Once", factoryId: "example-editorial", cronExpr: "0 3 * * *" });
  const [runId = ""] = (yield* triggerSchedule.run(deps, { scheduleId: schedule.id })).createdRunIds;
  yield* upsertSession.run(deps, { sessionId: "ses_1", runId, stageId: "draft", protocol: "claude-agent-rpc", providerId: "claude", nativeSessionId: "" });
  return { deps, runId };
});

it.effect("tells of each session what its run makes, how that stands and how long the agent worked", () => Effect.gen(function* () {
  const { deps, runId } = yield* oneSession();
  const item = { itemId: "answer", sessionId: "ses_1", stageId: "draft", protocol: "claude-agent-rpc", turnIndex: 0, itemType: "message_delta", status: "completed", durationMs: 4_000 } as const;
  yield* deps.agentTranscripts.upsertStreamItem(runId, item);
  const made = yield* deps.dispatch.getRun(runId);

  const { sessions } = yield* answers(yield* listSessions.run(deps, { runId }));
  expect(sessions).toEqual([expect.objectContaining({ session_id: "ses_1", run_title: made?.title, run_status: "queued", worked_ms: 4_000, working_since: null, used_tokens: null })]);
}));

// A worker reads this list too, and may be newer than its control plane.
it.effect("reads the list of an older control plane, which tells nothing but the session itself", () => Effect.gen(function* () {
  const { deps } = yield* oneSession();
  const sessions = yield* deps.agentSessions.list();
  expect(yield* answers({ sessions })).toEqual({ sessions });
}));
