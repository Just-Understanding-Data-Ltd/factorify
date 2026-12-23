import { describe, expect, it } from "vitest";
import type { AgentConversation } from "../../lib/types";
import { answered, answerPlace, asked, called, did, noted, ran, thought, wrote } from "../../testing/conversation";
import { threadRows, type ThreadRow } from "./thread-rows";

/** A row in a few words, so that a whole thread is read at a glance. */
const brief = (row: ThreadRow): string => {
  switch (row.kind) {
    case "question":
      return `${row.byPerson ? "person" : "step"}: ${row.message.content_text}`;
    case "turn":
      return `${row.state}${row.ms === null ? "" : ` ${row.ms / 1000}s`}${row.foldable ? (row.open ? " open" : " closed") : ""}`;
    case "work":
      return row.steps.map(({ line, state }) => (state === "done" ? line : `${line} (${state})`)).join(", ");
    case "text":
      return `${row.live ? "writes" : "said"}: ${row.text}`;
    case "answer":
      return `answer: ${row.message.content_text}`;
    case "error":
      return row.text === "" ? row.title : `${row.title}: ${row.text}`;
    case "note":
      return `note: ${row.text}`;
    default:
      return row.kind;
  }
};
const rowsOf = (conversation: AgentConversation, { isLive = false, toggled = [] }: { readonly isLive?: boolean; readonly toggled?: ReadonlyArray<string> } = {}) =>
  threadRows(conversation, { isLive, toggled }).map(brief);

const done = {
  messages: [asked("Write a draft", 0), answered("Here it is", 60, { metadata_json: '{"durationMs":58000}' })],
  items: [answerPlace(2, 60, "Here it is"), thought("I need the notes.", 3, 4), ran("ls", 5, 6, "notes.md"), did("token_usage", 7, 7, { used_tokens: 900 })],
};

describe("a conversation as it is read", () => {
  it("folds what the agent did under how long it worked, once it has answered", () => {
    expect(rowsOf(done)).toEqual(["step: Write a draft", "done 58s closed", "answer: Here it is"]);
    const [, turn] = threadRows(done, { isLive: false, toggled: [] });
    expect(rowsOf(done, { toggled: [turn?.key ?? ""] })).toEqual(["step: Write a draft", "done 58s open", "I need the notes., Ran ls", "answer: Here it is"]);
  });

  it("folds nothing where the agent only answered", () => {
    expect(rowsOf({ ...done, items: [answerPlace(2, 60, "Here it is")] })).toEqual(["step: Write a draft", "done 58s", "answer: Here it is"]);
  });

  it("shows what the agent does as it does it, and ends with what goes on now", () => {
    const live = (...items: AgentConversation["items"]) => rowsOf({ messages: [asked("Write a draft", 0)], items: [answerPlace(2, null), ...items] }, { isLive: true });
    expect(live()).toEqual(["step: Write a draft", "live", "thinking"]);
    expect(live(ran("ls", 3, 4), ran("pnpm test", 5, null))).toEqual(["step: Write a draft", "live", "Ran ls, Running pnpm test (live)"]);
    expect(live(ran("ls", 3, 4))).toEqual(["step: Write a draft", "live", "Ran ls", "thinking"]);
    expect(live(thought("Now the notes.", 3, null))).toEqual(["step: Write a draft", "live", "Now the notes. (live)"]);
    // A thought goes on only while nothing has come after it.
    expect(live(thought("Now the notes.", 3, null), ran("ls", 4, null))).toEqual(["step: Write a draft", "live", "Now the notes., Running ls (live)"]);
  });

  // The worker makes the answer's place before the agent does anything, and the text comes last.
  it("shows the answer that is being written below the work that led to it", () => {
    const conversation = { messages: [asked("Write a draft", 0)], items: [answerPlace(2, null, "Here"), ran("ls", 3, 4)] };
    expect(rowsOf(conversation, { isLive: true })).toEqual(["step: Write a draft", "live", "Ran ls", "writes: Here"]);
  });

  it("keeps what an agent says between its steps where it said it, and says its answer once", () => {
    const between = { ...did("message_delta", 4, 5, { detail_text: "First the notes." }) };
    const last = { ...did("message_delta", 58, 59, { detail_text: "Here it is" }) };
    const items = [answerPlace(2, 60, "Here it is"), ran("ls", 3, 4), between, ran("cat notes.md", 6, 7), last];
    const [, turn] = threadRows({ ...done, items }, { isLive: false, toggled: [] });
    expect(rowsOf({ ...done, items }, { toggled: [turn?.key ?? ""] })).toEqual([
      "step: Write a draft", "done 58s open", "Ran ls", "said: First the notes.", "Ran cat notes.md", "answer: Here it is",
    ]);
  });

  // A step that goes on with its conversation asks in the modes that a person does.
  it("does not take a step's next question for a person's", () => {
    const again = wrote("And the title?", 100, { metadata_json: '{"askedBy":"factory"}' });
    expect(rowsOf({ ...done, messages: [...done.messages, again] }).at(-1)).toBe("step: And the title?");
  });

  it("starts a new turn with each question, and tells a person's from a step's", () => {
    const messages = [...done.messages, wrote("Shorter, please", 100), answered("Shorter", 110)];
    expect(rowsOf({ messages, items: [...done.items, answerPlace(101, 110, "Shorter")] })).toEqual([
      "step: Write a draft", "done 58s closed", "answer: Here it is",
      "person: Shorter, please", "done 9s", "answer: Shorter",
    ]);
  });

  it("shows that a question still waits, without saying that anybody works on it", () => {
    expect(rowsOf({ messages: [...done.messages, wrote("Shorter", 100)], items: done.items }).slice(-1)).toEqual(["person: Shorter"]);
    const note = noted("No step was left to answer this message.", 120);
    expect(rowsOf({ messages: [wrote("Shorter", 100), note], items: [] })).toEqual(["person: Shorter", "note: No step was left to answer this message."]);
  });
});

describe("a conversation that ended", () => {
  // Every call of Claude's was once left in progress for ever.
  it("shows nothing as still going on", () => {
    const items = [answerPlace(2, 60, "Here it is"), ran("ls", 5, null), thought("Hm.", 6, null)];
    const [, turn] = threadRows({ ...done, items }, { isLive: false, toggled: [] });
    expect(rowsOf({ ...done, items }, { toggled: [turn?.key ?? ""] })).toContain("Ran ls, Hm.");
    expect(rowsOf({ messages: [asked("Write a draft", 0)], items })).toEqual(["step: Write a draft", "stopped 58s open", "Stopped ls (stopped), Hm.", "said: Here it is"]);
  });

  it("tells what was cut short from what failed", () => {
    const cut = "Cut short: the attempt ended first.";
    const items = [
      answerPlace(2, 30, cut, { status: "failed" }),
      ran("pnpm test", 5, 6, "1 failed", { status: "failed" }),
      ran("pnpm build", 7, 30, `building\n\n${cut}`, { status: "failed" }),
      thought(cut, 8, 30),
    ];
    expect(rowsOf({ messages: [asked("Write a draft", 0)], items })).toEqual([
      "step: Write a draft", "stopped 28s open", "Failed pnpm test (failed), Stopped pnpm build (stopped), Thought",
    ]);
  });

  it("says that a turn failed and why, once", () => {
    const failed = (text: string, ...items: AgentConversation["items"]) =>
      rowsOf({ messages: [asked("Write a draft", 0), answered(text, 20)], items: [answerPlace(2, 20, text, { status: "failed" }), ...items] });
    const error = (text: string, title = "Agent error") => did("dynamic_tool_call", 19, 19, { status: "failed", title, detail_text: text });
    expect(failed("Not signed in", error("Not signed in"))).toEqual(["step: Write a draft", "failed 18s", "The agent stopped before it was done: Not signed in"]);
    expect(failed("Half of it", error("Overloaded"))).toEqual(["step: Write a draft", "failed 18s", "answer: Half of it", "The agent stopped before it was done: Overloaded"]);
    expect(failed("Half of it")).toEqual(["step: Write a draft", "failed 18s", "answer: Half of it", "The agent stopped before it was done"]);
    expect(failed("Come back at 5", error("Come back at 5", "Provider quota / rate limit")).at(-1)).toBe("The provider's usage limit was reached: Come back at 5");
  });

  it("shows each try of a turn that was asked again after it failed", () => {
    const messages = [asked("Write a draft", 0), answered("Overloaded", 10), answered("Here it is", 60)];
    const items = [answerPlace(2, 10, "Overloaded", { status: "failed" }), did("dynamic_tool_call", 9, 9, { status: "failed", title: "Agent error", detail_text: "Overloaded" }), answerPlace(40, 60, "Here it is")];
    expect(rowsOf({ messages, items })).toEqual(["step: Write a draft", "failed 8s", "The agent stopped before it was done: Overloaded", "done 20s", "answer: Here it is"]);
    // The first was cut short, so nothing answers it.
    const cut = [answerPlace(2, 10, "Cut short: the attempt ended first.", { status: "failed" }), answerPlace(40, 60, "Here it is")];
    expect(rowsOf({ messages: [asked("Write a draft", 0), answered("Here it is", 60)], items: cut })).toEqual(["step: Write a draft", "stopped 8s", "done 20s", "answer: Here it is"]);
  });

  it("keeps an error that the agent got over with the rest of its work", () => {
    const items = [answerPlace(2, 60, "Here it is"), ran("ls", 3, 4), did("dynamic_tool_call", 9, 9, { status: "failed", title: "Agent error", detail_text: "Overloaded" })];
    expect(rowsOf({ ...done, items })).toEqual(["step: Write a draft", "done 58s closed", "answer: Here it is"]);
  });

  it("always shows where the agent's memory of the conversation was made shorter", () => {
    const items = [answerPlace(2, 60, "Here it is"), ran("ls", 3, 4), did("context_compaction", 9, 9, { title: "Context compacted" }), called("Read", { file_path: "/a.md" }, 10, 11)];
    expect(rowsOf({ ...done, items })).toEqual(["step: Write a draft", "done 58s closed", "compacted", "answer: Here it is"]);
  });
});

it("gives every row a key of its own that stays while the thread grows", () => {
  const keys = (items: AgentConversation["items"]) => threadRows({ messages: [asked("Write a draft", 0)], items }, { isLive: true, toggled: [] }).map(({ key }) => key);
  const before = keys([answerPlace(2, null), ran("ls", 3, 4)]);
  const after = keys([answerPlace(2, null, "Here"), ran("ls", 3, 4), ran("pnpm test", 5, 6)]);
  expect(new Set(before).size).toBe(before.length);
  expect(after.slice(0, 3)).toEqual(before.slice(0, 3));
});
