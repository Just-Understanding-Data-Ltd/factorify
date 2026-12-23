import { Schema } from "effect";
import { expect, it } from "vitest";
import { run } from "@factorify/testing/testing";
import { openFactoryTestDeps } from "../../workflows/run-workflow/testing";
import { createSchedule, triggerSchedule } from "../schedules/use-cases";
import * as contract from "./contract";
import { listSessions, upsertSession } from "./use-cases";

const answers = Schema.decodeUnknownEffect(contract.listSessions.output);

const oneSession = async () => {
  const { deps } = await run(openFactoryTestDeps());
  const { schedule } = await run(createSchedule.run(deps, { name: "Once", factoryId: "example-editorial", cronExpr: "0 3 * * *" }));
  const [runId = ""] = (await run(triggerSchedule.run(deps, { scheduleId: schedule.id }))).createdRunIds;
  await run(upsertSession.run(deps, { sessionId: "ses_1", runId, stageId: "draft", protocol: "claude-agent-rpc", providerId: "claude", nativeSessionId: "" }));
  return { deps, runId };
};

it("tells of each session what its run makes, how that stands and how long the agent worked", async () => {
  const { deps, runId } = await oneSession();
  const item = { itemId: "answer", sessionId: "ses_1", stageId: "draft", protocol: "claude-agent-rpc", turnIndex: 0, itemType: "message_delta", status: "completed", durationMs: 4_000 } as const;
  await run(deps.agentTranscripts.upsertStreamItem(runId, item));
  const made = await run(deps.dispatch.getRun(runId));

  const { sessions } = await run(answers(await run(listSessions.run(deps, { runId }))));
  expect(sessions).toEqual([expect.objectContaining({ session_id: "ses_1", run_title: made?.title, run_status: "queued", worked_ms: 4_000, working_since: null, used_tokens: null })]);
});

// A worker reads this list too, and may be newer than its control plane.
it("reads the list of an older control plane, which tells nothing but the session itself", async () => {
  const { deps } = await oneSession();
  const sessions = await run(deps.agentSessions.list());
  expect(await run(answers({ sessions }))).toEqual({ sessions });
});
