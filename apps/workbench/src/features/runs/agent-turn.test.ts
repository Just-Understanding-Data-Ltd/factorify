import { PROPOSAL_FACTORY_ID, SUPERVISOR_FACTORY_ID } from "@factorify/application/control-plane/schemas";
import { describe, expect, it } from "vitest";
import { type Draft, messageOf, whyClosed } from "./agent-turn";

const image = { artifactId: "a1", mimeType: "image/png", filename: "tides.png", mediaUrl: "/f.png", bytes: 1, sha256: "ab" };
const sent = (draft: Partial<Draft>, sessionId: string | null = "s1") => messageOf({ text: "", files: [], protocol: null, copy: null, ...draft }, { runId: "run_1", stageId: "draft", sessionId });

describe("a message to an agent", () => {
  it("goes on with the conversation, from the step that it belongs to", () => {
    expect(sent({ text: " Shorter, please ", files: [image] })).toEqual({
      runId: "run_1", fromStage: "draft", invalidateDownstream: true, mode: "resume", sessionId: "s1", prompt: "Shorter, please", attachmentIds: ["a1"],
    });
  });

  it("may be the first one to a step", () => {
    expect(sent({ text: "Hello" }, null)).toEqual({ runId: "run_1", fromStage: "draft", invalidateDownstream: true, mode: "resume", prompt: "Hello" });
  });

  it("begins a copy of all that was said, or of what was said up to an answer", () => {
    expect(sent({ text: "Hello", copy: { sessionId: "s1", after: null } })).toMatchObject({ mode: "fork", sessionId: "s1" });
    // That answer is from the conversation which this one is a copy of.
    expect(sent({ text: "Hello", copy: { sessionId: "s0", after: { turnIndex: 3, at: "2026-12-21T07:00:00.000Z" } } })).toMatchObject({ mode: "fork", sessionId: "s0", forkFromTurn: 3 });
  });

  // The workbench always named its default agent, so a copy of a Codex conversation was answered by Claude.
  it("names an agent only when a person picked one", () => {
    expect(sent({ text: "Hello" })).not.toHaveProperty("protocol");
    expect(sent({ text: "Hello", protocol: "pi-rpc" })).toMatchObject({ protocol: "pi-rpc" });
  });
});

describe("why nobody answers any more", () => {
  const run = { history_pruned_at: null, factory_id: "clips" };

  it("is said in one line", () => {
    expect(whyClosed(run, false)).toBeNull();
    expect(whyClosed({ ...run, history_pruned_at: "2026-12-21T07:00:00.000Z" }, false)).toMatch(/history of this run was deleted/);
    expect(whyClosed(run, true)).toMatch(/older kind/);
    expect(whyClosed({ ...run, factory_id: PROPOSAL_FACTORY_ID }, false)).toMatch(/new one/);
    expect(whyClosed({ ...run, factory_id: SUPERVISOR_FACTORY_ID }, false)).toMatch(/on the page of its factory/);
  });
});
