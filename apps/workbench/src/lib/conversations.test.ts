import { describe, expect, it } from "vitest";
import { at, session } from "../testing/conversation";
import { entry } from "../testing/fixtures";
import { agentInWords, agentsAsked, contextOf, conversationAt, conversationsOf, conversationState } from "./conversations";

describe("the conversations of a run", () => {
  const names = (...sessions: Parameters<typeof conversationsOf>[0]) => conversationsOf(sessions).map(({ step, name }) => (name === "" ? step : `${step}: ${name}`));

  it("are known by the step that asked, in the order in which they began", () => {
    expect(names(session("b", { stage_id: "judge", created_at: at(9) }), session("a", { created_at: at(1) }))).toEqual(["draft", "judge"]);
  });

  it("are counted where a step has several", () => {
    expect(names(session("b", { created_at: at(9) }), session("a", { created_at: at(1) }))).toEqual(["draft: Conversation 1", "draft: Conversation 2"]);
  });

  it("say which one is a copy, and of what", () => {
    const copy = (id: string, of: string, second: number) => session(id, { parent_session_id: of, forked_from_turn: 1, created_at: at(second) });
    expect(names(session("a"), copy("b", "a", 5), copy("c", "b", 9))).toEqual(["draft: Original", "draft: Copy 1", "draft: Copy 2"]);
    expect(names(session("a"), session("b", { created_at: at(3) }), copy("c", "b", 5))).toEqual(["draft: Conversation 1", "draft: Conversation 2", "draft: Copy of conversation 2"]);
    // What it was copied from is gone.
    expect(names(copy("b", "a", 5))).toEqual(["draft: Copy 1"]);
    // It goes on from an earlier run.
    expect(names(session("b", { parent_session_id: "a" }))).toEqual(["draft"]);
  });
});

describe("the conversation that is meant", () => {
  const conversations = conversationsOf([session("a", { created_at: at(1) }), session("b", { created_at: at(9) }), session("c", { stage_id: "judge", created_at: at(5) })]);
  const found = (sessionId: string | null, stageId: string) => conversationAt(conversations, { sessionId, stageId })?.session.session_id;

  it("is the one that is named, or the newest of the step", () => {
    expect(found("a", "judge")).toBe("a");
    expect(found(null, "draft")).toBe("b");
    expect(found("gone", "judge")).toBe("c");
    expect(found(null, "")).toBe("b");
    expect(found(null, "publish")).toBeUndefined();
  });
});

describe("what a conversation does", () => {
  const state = (status: string, run: string) => conversationState(session("a", { status }), run);

  it("is told by its run too, which knows whether anybody works on it", () => {
    expect(state("active", "running")).toBe("working");
    expect(state("active", "queued")).toBe("waiting");
    expect(state("active", "failed")).toBe("stopped");
    // It waits for a person, and for no worker.
    expect(state("active", "waiting-human-review")).toBe("stopped");
    expect(state("paused", "queued")).toBe("stopped");
    expect(state("completed", "running")).toBe("done");
    expect(state("failed", "running")).toBe("failed");
  });
});

describe("the agent of a conversation", () => {
  const providers = [{ providerId: "claude-work", offered: { models: [{ id: "opus", label: "Opus 4.5" }, { id: "haiku", label: "Haiku 4.5" }] } }];
  const agent = (agents: Parameters<typeof agentInWords>[1], over = {}) => agentInWords(session("a", { provider_id: "claude-work", ...over }), agents, providers);

  it("is told with its model, by the name that its maker gave it, and how hard it thinks", () => {
    expect(agent([{ instanceId: "claude-work", model: "opus", reasoning: "high" }])).toBe("Claude Code, Opus 4.5, high reasoning");
    expect(agent([{ instanceId: "claude-work", model: "opus" }])).toBe("Claude Code, Opus 4.5");
    expect(agent([{ instanceId: "claude-work", model: "sonnet-9" }])).toBe("Claude Code, sonnet-9");
  });

  it("is told without one when nobody knows the model", () => {
    expect(agent([])).toBe("Claude Code");
    expect(agent([{ instanceId: "codex", model: "gpt" }])).toBe("Claude Code");
    // The step asked it twice, once with each.
    expect(agent([{ instanceId: "claude-work", model: "opus" }, { instanceId: "claude-work", model: "haiku" }])).toBe("Claude Code");
    expect(agent([], { protocol: "unheard-of", provider_id: "mine" })).toBe("mine");
  });
});

describe("who was asked in a conversation", () => {
  it("is told by the try of its step to which it belongs", () => {
    const asked = (model: string) => [{ instanceId: "claude-work", model }];
    const entries = [
      entry("draft", 1, 10, { status: "forgotten", agents: asked("opus") }),
      entry("judge", 12, 20, { agents: asked("sonnet") }),
      entry("draft", 30, null, { agents: asked("haiku") }),
    ];
    expect(agentsAsked(entries, session("a", { created_at: at(2) }))).toEqual(asked("opus"));
    // A person wrote to it before the step began again.
    expect(agentsAsked(entries, session("b", { created_at: at(25) }))).toEqual(asked("haiku"));
    expect(agentsAsked(entries, session("c", { stage_id: "publish" }))).toEqual([]);
  });
});

describe("how much of an agent's context is used", () => {
  it("is a share of what the agent has", () => {
    expect(contextOf(92_000, 200_000)).toEqual({ percent: 46, text: "92k of 200k tokens" });
    expect(contextOf(1_250, 32_000)).toEqual({ percent: 4, text: "1.3k of 32k tokens" });
    expect(contextOf(400_000, 1_000_000)).toEqual({ percent: 40, text: "400k of 1M tokens" });
    // There is room for a little more.
    expect(contextOf(199_500, 200_000)?.percent).toBe(99);
    expect(contextOf(210_000, 200_000)?.percent).toBe(100);
  });

  it("is taken of the usual size when the agent does not say, unless it already uses more", () => {
    expect(contextOf(92_000, null)).toEqual({ percent: 46, text: "92k of 200k tokens" });
    expect(contextOf(312_000, null)).toEqual({ percent: null, text: "312k tokens" });
  });

  it("is not made up", () => {
    expect(contextOf(null, 200_000)).toBeNull();
  });
});
