import { turnFailure } from "@factorify/provider-core";
import { providerForProtocol } from "@factorify/provider-registry";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { makeTurnStream, resolveConversationTarget } from "./agent-turn-stream";

const baseSession = (overrides: {
  readonly session_id?: string;
  readonly protocol?: string;
  readonly native_session_id?: string;
  readonly parent_session_id?: string | null;
  readonly forked_from_turn?: number | null;
}) => ({
  session_id: overrides.session_id ?? "ses_1",
  protocol: overrides.protocol ?? "claude-agent-rpc",
  provider_id: "claude",
  run_id: "run_1",
  stage_id: "build",
  native_session_id: overrides.native_session_id ?? "",
  workspace_path: null,
  parent_session_id: overrides.parent_session_id ?? null,
  forked_from_turn: overrides.forked_from_turn ?? null,
  status: "active",
  created_at: "2026-12-21T07:00:00Z",
  updated_at: "2026-12-21T07:00:00Z",
});

describe("resolveConversationTarget", () => {
  const claude = providerForProtocol("claude-agent-rpc");

  it("resumes own native session when present and not replaying", () => {
    expect(claude).toBeDefined();
    if (!claude) return;
    const session = baseSession({ session_id: "ses_1", native_session_id: "native_abc" });
    expect(
      resolveConversationTarget({
        session,
        sessionId: "ses_1",
        conversations: { sessions: [session], messages: [] },
        provider: claude,
        isFork: false,
        replay: false,
      }),
    ).toEqual({ _tag: "resume", nativeId: "native_abc" });

    expect(
      resolveConversationTarget({
        session,
        sessionId: "ses_1",
        conversations: { sessions: [session], messages: [] },
        provider: claude,
        isFork: false,
        replay: true,
      }),
    ).toEqual({ _tag: "fresh" });
  });

  it("forks parent native session only when forking at parent tip turn", () => {
    expect(claude).toBeDefined();
    if (!claude) return;
    const parent = baseSession({ session_id: "ses_parent", native_session_id: "native_parent" });
    const childAtTip = baseSession({ session_id: "ses_child", parent_session_id: "ses_parent", forked_from_turn: 2 });
    const childBeforeTip = baseSession({ session_id: "ses_child", parent_session_id: "ses_parent", forked_from_turn: 1 });
    const messages = [
      {
        id: "m1",
        session_id: "ses_parent",
        run_id: "run_1",
        stage_id: "build",
        turn_index: 2,
        role: "assistant",
        mode: "normal",
        content_text: "done",
        attachments_json: "[]",
        metadata_json: "{}",
        created_at: "2026-12-21T07:00:00Z",
      },
    ];

    expect(
      resolveConversationTarget({
        session: childAtTip,
        sessionId: "ses_child",
        conversations: { sessions: [parent, childAtTip], messages },
        provider: claude,
        isFork: true,
        replay: false,
      }),
    ).toEqual({ _tag: "fork", nativeId: "native_parent" });

    expect(
      resolveConversationTarget({
        session: childBeforeTip,
        sessionId: "ses_child",
        conversations: { sessions: [parent, childBeforeTip], messages },
        provider: claude,
        isFork: true,
        replay: false,
      }),
    ).toEqual({ _tag: "fresh" });
  });
});

describe("makeTurnStream", () => {
  it("closes stream after drain and allows fresh retry only before side effects or cost", async () => {
    const posted: Array<string> = [];
    const postStreamEvent = vi.fn((_runId: string, payload: { readonly itemId?: string | undefined; readonly status?: string | undefined }) => {
      posted.push(`${payload.itemId ?? ""}:${payload.status ?? ""}`);
      return Effect.void;
    });
    const upsertSession = vi.fn(() => Effect.void);
    const controller = new AbortController();

    const stream = makeTurnStream({
      runId: "run_1",
      providerId: "claude",
      modelToUse: "claude-sonnet-4-5",
      authMode: "oauth",
      isPaid: false,
      ownNativeId: undefined,
      place: { attempt: 1, sessionId: "ses_1", stageId: "build", protocol: "claude-agent-rpc", turnIndex: 1 },
      conversationOf: {
        attempt: 1,
        sessionId: "ses_1",
        protocol: "claude-agent-rpc",
        providerId: "claude",
        workspacePath: "/tmp/ws",
        runId: "run_1",
        stageId: "build",
      },
      signal: controller.signal,
      startedAtMs: Date.now(),
      client: { postStreamEvent, upsertSession },
      runEffect: (eff) => Effect.runPromise(eff),
    });

    expect(stream.canRetryFresh("native_1", turnFailure("failed", "gone"))).toBe(true);
    expect(stream.canRetryFresh(undefined, turnFailure("failed", "gone"))).toBe(false);

    stream.resetForFreshRetry();
    expect(stream.startedAnew()).toBe(true);

    stream.addOutput({
      events: [{ itemId: "tool_1", itemType: "command_execution", status: "inProgress", title: "Run", detailText: "" }],
    });
    expect(stream.didSomething()).toBe(true);
    expect(stream.canRetryFresh("native_1", turnFailure("failed", "gone"))).toBe(false);

    await Effect.runPromise(stream.finishAndDrain("msg_1", false));
    expect(posted).toEqual(["tool_1:inProgress", "tool_1:failed"]);
  });
});
