import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { artifacts, factoryRuns } from "@domains/factory-runs/schema";
import { insertRuns } from "@domains/factory-runs/testing";
import { openTestDb } from "@factorify/testing/testing";
import { makeAgentSessions } from "./agent-sessions";
import { makeAgentTranscripts } from "./agent-transcripts";
import { agentMessages, agentSessions, agentStreamItems } from "./schema";

/** Two runs that worker w2 holds, each at its second attempt. */
const setup = () => {
  const { db } = openTestDb(agentMessages, agentStreamItems, agentSessions, artifacts, factoryRuns);
  const held = { status: "running", leased_by_worker: "w2", attempts: 2, lease_expires_at: "2099-01-01T00:00:00.000Z" };
  insertRuns(db, { id: "run_a", ...held }, { id: "run_b", ...held });
  return { db, transcripts: makeAgentTranscripts(db), sessions: makeAgentSessions(db) };
};

const answer = { messageId: "msg_1", sessionId: "s1", stageId: "draft", role: "assistant", contentText: "Tea is a leaf" } as const;

describe("a message that a worker sends again", () => {
  // @spec INV-DISPATCH-060
  it.effect("is stored once, and answered with what was stored", () => Effect.gen(function* () {
    const { transcripts } = setup();
    const first = yield* transcripts.recordMessage("run_a", answer);
    expect(first).toMatchObject({ id: "msg_1", turn_index: 0 });
    expect(yield* transcripts.recordMessage("run_a", answer)).toEqual(first);
    expect(yield* transcripts.listMessages("run_a")).toEqual([first]);
  }));

  // @spec INV-DISPATCH-060
  it.effect("is another message when its id is another, or it has none, though it says the same", () => Effect.gen(function* () {
    const { transcripts } = setup();
    const { messageId: _, ...unnamed } = answer;
    for (const message of [answer, { ...answer, messageId: "msg_2" }, unnamed, unnamed]) yield* transcripts.recordMessage("run_a", message);
    expect((yield* transcripts.listMessages("run_a")).map(({ turn_index }) => turn_index)).toEqual([0, 1, 2, 3]);
  }));

  // @spec INV-DISPATCH-060
  it.effect("is refused when its id is that of a message elsewhere", () => Effect.gen(function* () {
    const { transcripts } = setup();
    yield* transcripts.recordMessage("run_a", answer);
    for (const [runId, sessionId] of [["run_a", "s2"], ["run_b", "s1"]] as const) {
      expect(yield* Effect.flip(transcripts.recordMessage(runId, { ...answer, sessionId }))).toMatchObject({ code: "conflict" });
    }
    expect(yield* transcripts.listMessages("run_b")).toEqual([]);
  }));
});

describe("a worker that no longer holds the run", () => {
  const session = { sessionId: "s1", runId: "run_a", stageId: "draft", protocol: "claude-agent-rpc", providerId: "claude", nativeSessionId: "n" } as const;
  const item = { itemId: "itm_1", sessionId: "s1", stageId: "draft", itemType: "reasoning" } as const;

  // @spec INV-DISPATCH-063
  it.effect.each([
    ["another worker", { workerId: "w1", attempt: 2 }],
    ["an earlier attempt", { workerId: "w2", attempt: 1 }],
  ] as const)("writes no message, item or session: %s", ([, writer]) => Effect.gen(function* () {
    const { transcripts, sessions } = setup();
    for (const write of [
      transcripts.recordMessage("run_a", { ...answer, ...writer }),
      transcripts.upsertStreamItem("run_a", { ...item, ...writer }),
      sessions.upsert({ ...session, ...writer }),
    ]) {
      expect(yield* Effect.flip(write)).toMatchObject({ code: "conflict" });
    }
    expect(yield* transcripts.listMessages("run_a")).toEqual([]);
    expect(yield* transcripts.listStreamItems("run_a")).toEqual([]);
    expect(yield* sessions.list("run_a")).toEqual([]);
  }));

  // An older worker does not say which attempt it writes for.
  // @spec INV-DISPATCH-063
  it.effect.each([["the one that holds it", { workerId: "w2", attempt: 2 }], ["one that does not say", {}]] as const)("unlike %s", ([, writer]) => Effect.gen(function* () {
    const { transcripts, sessions } = setup();
    yield* transcripts.recordMessage("run_a", { ...answer, ...writer });
    yield* transcripts.upsertStreamItem("run_a", { ...item, ...writer });
    yield* sessions.upsert({ ...session, ...writer });
    expect(yield* transcripts.listMessages("run_a")).toHaveLength(1);
    expect(yield* transcripts.listStreamItems("run_a")).toHaveLength(1);
    expect(yield* sessions.list("run_a")).toHaveLength(1);
  }));
});
