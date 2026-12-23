import { describe, expect, it } from "vitest";
import { artifacts, factoryRuns } from "@domains/factory-runs/schema";
import { createFactoryRunsFactory } from "@domains/factory-runs/testing";
import { failureOf, openTestDb, run } from "@factorify/testing/testing";
import { makeAgentSessions } from "./agent-sessions";
import { makeAgentTranscripts } from "./agent-transcripts";
import { agentMessages, agentSessions, agentStreamItems } from "./schema";

/** Two runs that worker w2 holds, each at its second attempt. */
const setup = () => {
  const { db } = openTestDb(agentMessages, agentStreamItems, agentSessions, artifacts, factoryRuns);
  const held = { status: "running", leased_by_worker: "w2", attempts: 2, lease_expires_at: "2099-01-01T00:00:00.000Z" };
  for (const id of ["run_a", "run_b"]) db.insert(factoryRuns).values(createFactoryRunsFactory({ id, ...held })).run();
  return { db, transcripts: makeAgentTranscripts(db), sessions: makeAgentSessions(db) };
};

const answer = { messageId: "msg_1", sessionId: "s1", stageId: "draft", role: "assistant", contentText: "Tea is a leaf" } as const;

describe("a message that a worker sends again", () => {
  // @spec INV-DISPATCH-060
  it("is stored once, and answered with what was stored", async () => {
    const { transcripts } = setup();
    const first = await run(transcripts.recordMessage("run_a", answer));
    expect(first).toMatchObject({ id: "msg_1", turn_index: 0 });
    expect(await run(transcripts.recordMessage("run_a", answer))).toEqual(first);
    expect(await run(transcripts.listMessages("run_a"))).toEqual([first]);
  });

  // @spec INV-DISPATCH-060
  it("is another message when its id is another, or it has none, though it says the same", async () => {
    const { transcripts } = setup();
    const { messageId: _, ...unnamed } = answer;
    for (const message of [answer, { ...answer, messageId: "msg_2" }, unnamed, unnamed]) await run(transcripts.recordMessage("run_a", message));
    expect((await run(transcripts.listMessages("run_a"))).map(({ turn_index }) => turn_index)).toEqual([0, 1, 2, 3]);
  });

  // @spec INV-DISPATCH-060
  it("is refused when its id is that of a message elsewhere", async () => {
    const { transcripts } = setup();
    await run(transcripts.recordMessage("run_a", answer));
    for (const [runId, sessionId] of [["run_a", "s2"], ["run_b", "s1"]] as const) {
      expect(await failureOf(transcripts.recordMessage(runId, { ...answer, sessionId }))).toMatchObject({ code: "conflict" });
    }
    expect(await run(transcripts.listMessages("run_b"))).toEqual([]);
  });
});

describe("a worker that no longer holds the run", () => {
  const session = { sessionId: "s1", runId: "run_a", stageId: "draft", protocol: "claude-agent-rpc", providerId: "claude", nativeSessionId: "n" } as const;
  const item = { itemId: "itm_1", sessionId: "s1", stageId: "draft", itemType: "reasoning" } as const;

  // @spec INV-DISPATCH-063
  it.each([
    ["another worker", { workerId: "w1", attempt: 2 }],
    ["an earlier attempt", { workerId: "w2", attempt: 1 }],
  ])("writes no message, item or session: %s", async (_, writer) => {
    const { transcripts, sessions } = setup();
    for (const write of [
      transcripts.recordMessage("run_a", { ...answer, ...writer }),
      transcripts.upsertStreamItem("run_a", { ...item, ...writer }),
      sessions.upsert({ ...session, ...writer }),
    ]) {
      expect(await failureOf(write)).toMatchObject({ code: "conflict" });
    }
    expect(await run(transcripts.listMessages("run_a"))).toEqual([]);
    expect(await run(transcripts.listStreamItems("run_a"))).toEqual([]);
    expect(await run(sessions.list("run_a"))).toEqual([]);
  });

  // An older worker does not say which attempt it writes for.
  // @spec INV-DISPATCH-063
  it.each([["the one that holds it", { workerId: "w2", attempt: 2 }], ["one that does not say", {}]])("unlike %s", async (_, writer) => {
    const { transcripts, sessions } = setup();
    await run(transcripts.recordMessage("run_a", { ...answer, ...writer }));
    await run(transcripts.upsertStreamItem("run_a", { ...item, ...writer }));
    await run(sessions.upsert({ ...session, ...writer }));
    expect(await run(transcripts.listMessages("run_a"))).toHaveLength(1);
    expect(await run(transcripts.listStreamItems("run_a"))).toHaveLength(1);
    expect(await run(sessions.list("run_a"))).toHaveLength(1);
  });
});
