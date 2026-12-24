/** A person reads what an agent did for a run and answers it, with the workbench as it runs. */
import { RunEntrySchema } from "@factorify/sdk/protocol";
import { Effect, Schema } from "effect";
import { HtmlLocator } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { expect, it, vi } from "vitest";
import type { AgentMessageRow, AgentStreamItemRow, SessionRow } from "../../lib/types";
import { button, inWorkbench } from "../../testing";
import { answered, answerPlace, asked, at, ran, session, wrote } from "../../testing/conversation";
import { entry, workflowRunData } from "../../testing/fixtures";

const { attr, inside, text } = Locator;
const { label, role } = HtmlLocator;

/** Answers for a run with these conversations. A message that is sent begins a copy, which the run then works on. */
const controlPlane = (sessions: ReadonlyArray<SessionRow>, messages: ReadonlyArray<AgentMessageRow>, items: ReadonlyArray<AgentStreamItemRow>) => {
  const { workflowRun, ...hierarchy } = workflowRunData([entry("draft", 1, 100)], { run: { status: "failed" } });
  const entries = Schema.encodeSync(Schema.Array(RunEntrySchema))(workflowRun?.entries ?? []);
  const sent: Array<string> = [];
  const copy = session("s2", { parent_session_id: "s1", forked_from_turn: 2, created_at: at(200), status: "active" });
  const told = () => (sent.length === 0 ? messages : [...messages, wrote("Shorter, please", 200, { session_id: "s2" })]);
  const answer = (path: string, of: string | null): object | null => {
    switch (path) {
      case "/v1/runs/run_1/hierarchy":
        return { ...hierarchy, run: { ...hierarchy.run, status: sent.length === 0 ? "failed" : "running" }, sessions: sent.length === 0 ? sessions : [copy, ...sessions] };
      case "/v1/runs/run_1/entries":
        return { entries };
      case "/v1/runs/run_1/messages":
        return { runId: "run_1", messages: told().filter(({ session_id }) => session_id === of || of === "s2") };
      case "/v1/runs/run_1/stream-events":
        return { runId: "run_1", items: items.filter(({ session_id }) => session_id === of) };
      default:
        return null;
    }
  };
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(url, "http://workbench");
    if (init?.method === "POST") {
      sent.push(String(init.body));
      return Promise.resolve(
        Response.json({ ok: true, runId: "run_1", fromStage: "draft", status: "queued", mode: "fork", sessionId: "s2", parentSessionId: "s1", nativeSessionId: null, messageId: "m9", attachmentCount: 0 }),
      );
    }
    const found = answer(pathname, searchParams.get("sessionId"));
    return Promise.resolve(found === null ? Response.json({ error: "Not found" }, { status: 404 }) : Response.json(found));
  });
  return sent;
};

it("opens a conversation, reads it, goes on from an answer in a copy, and closes it", () => {
  const sent = controlPlane(
    [session("s1", { native_session_id: "abc" })],
    [asked("Write a draft about the tides", 0), answered("## The first draft", 60, { turn_index: 2 }), wrote("And the moon?", 100), answered("## The second draft", 120)],
    [answerPlace(1, 60, "## The first draft"), ran("ls notes", 2, 3, "tides.md"), answerPlace(101, 120, "## The second draft")],
  );
  const drawer = (name: string) => role("dialog", { name });
  const field = label("Message to the agent");
  return inWorkbench("/workflows/run_1", (play) =>
    Effect.gen(function* () {
      yield* play.click(button("Agent conversations"));
      yield* play.expect(drawer("draft")).toExist();
      yield* play.expect(role("heading", { name: "The second draft" })).toExist();
      yield* play.expect(button("Copy the id of this conversation in Claude Code")).toExist();

      yield* play.expect(text("tides.md")).toBeAbsent();
      yield* play.click(button(/^Worked for 59s/));
      yield* play.click(button(/^Ran ls notes/));
      yield* play.expect(role("region", { name: "Output" })).toHaveText("tides.md");

      yield* play.click(button("Go on from here in a copy").pipe(inside(attr("data-key", "assistant-60"))));
      yield* play.expect(text("This goes into a copy with everything up to the answer of")).toExist();
      yield* play.type(field, "Shorter, please");
      yield* play.click(button("Send"));
      expect(sent).toEqual([JSON.stringify({ fromStage: "draft", invalidateDownstream: true, mode: "fork", sessionId: "s1", prompt: "Shorter, please", forkFromTurn: 2 })]);

      // The copy is what is shown then, and the run is at work on it.
      yield* play.expect(drawer("draft Copy 1")).toExist();
      yield* play.expect(attr("data-conversation-state", "working")).toExist();
      yield* play.expect(attr("data-said-by", "person").pipe(inside(attr("data-key", "user-200")))).toHaveText(/Shorter, please/);
      yield* play.expect(field).toHaveValue("");
      yield* play.expect(text("The run is at work.")).toExist();

      yield* play.click(button("Close"));
      yield* play.expect(drawer("draft Copy 1")).toBeAbsent();
    }),
  );
});

it("keeps the conversation and the message in it while the control plane is away for a moment", () => {
  controlPlane([session("s1")], [asked("Write a draft about the tides", 0), answered("## The first draft", 60, { turn_index: 2 })], [answerPlace(1, 60, "## The first draft")]);
  const field = label("Message to the agent");
  return inWorkbench("/workflows/run_1", (play) =>
    Effect.gen(function* () {
      yield* play.click(button("Agent conversations"));
      yield* play.type(field, "Half a thought");
      vi.stubGlobal("fetch", () => Promise.resolve(Response.json({ error: "Restarting" }, { status: 503 })));
      yield* play.click(button("Refresh"));
      yield* play.expect(text("Restarting")).toExist();
      yield* play.expect(field).toHaveValue("Half a thought");
    }),
  );
});
