import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { VirtualList, VirtualListEvents } from "effect/ui/kit";
import { Locator, Scene } from "effect/ui/testing";
import { describe, expect, it } from "vitest";
import { WorkbenchApiError } from "../../../lib/errors";
import { refresh } from "../../../lib/queries";
import type { AgentConversation, AgentStreamItemRow } from "../../../lib/types";
import { button } from "../../../testing";
import { answered, answerPlace, asked, at, called, did, noted, ran, thought, wrote } from "../../../testing/conversation";
import { AgentThread, AgentThreadEvents } from "./agent-thread";

const { attr, inside, tag, text } = Locator;
const { role } = HtmlLocator;

const start = (props: Partial<Parameters<typeof HtmlScene.start<typeof AgentThread>>[1]> = {}) =>
  HtmlScene.start(AgentThread, { runId: "run_1", sessionId: "s1", stageId: "draft", agent: "Claude Code", isLive: false, empty: "The agent has just begun.", canCopy: true, hasSent: false, ...props });
const shown = (conversation: AgentConversation, props: Parameters<typeof start>[0] = {}) => start(props).loaded("conversation", conversation);

/** A turn that took a minute, with these steps in it. */
const worked = (...items: ReadonlyArray<AgentStreamItemRow>): AgentConversation => ({
  messages: [asked("Write a draft", 0), answered("Here it is", 60, { metadata_json: '{"durationMs":58000}' })],
  items: [answerPlace(1, 60, "Here it is"), ...items],
});
const saidBy = (who: string) => attr("data-said-by", who);
const rowsOf = (kind: string) => attr("data-thread-row", kind);
const turn = button(/^Worked for/);

describe("what was said", () => {
  it("stands on the right in a bubble when a person said it, and as plain text when the agent did", () => {
    shown({ messages: [wrote("Shorter, please.\nAnd **bold**.", 0), answered("## Done\n\nIt has `90` words.", 9)], items: [] })
      .expect(saidBy("person")).toHaveText(/^YouShorter, please\. ?And bold\./)
      .expect(saidBy("person").pipe(inside(rowsOf("question")))).toHaveAttribute("class", /items-end/)
      .expect(tag("strong").pipe(inside(saidBy("person")))).toHaveText("bold")
      .expect(role("heading", { name: "Done", level: 2 }).pipe(inside(saidBy("agent")))).toExist()
      .expect(tag("code").pipe(inside(saidBy("agent")))).toHaveText("90");
  });

  it("keeps what a step asked to one line until it is opened, for nobody typed it", () => {
    const prompt = asked("# Your task\n\nWrite a draft about the tides.\n\n- Be brief", 0);
    const line = button(/^The step asked/);
    shown({ messages: [prompt, answered("Here it is", 9)], items: [] })
      .expect(line).toHaveText("The step askedYour task")
      .expect(text("Be brief")).toBeAbsent()
      .click(line).expect(line).toHaveAttribute("aria-expanded", "true").expect(role("region", { name: "What the step asked" })).toHaveText(/Your task.*about the tides.*Be brief/)
      .click(line).expect(text("Be brief")).toBeAbsent();
  });

  it("folds a long message of a person, and nothing of the agent's answer", () => {
    const long = Array.from({ length: 30 }, (_, index) => `Line ${index + 1}`).join("\n");
    shown({ messages: [wrote(long, 0), answered(long, 9)], items: [] })
      .expect(button("Show full message")).toHaveCount(1)
      .click(button("Show full message")).expect(button("Show less")).toHaveAttribute("aria-expanded", "true");
  });

  // Most steps ask for their answer as data, which an agent writes on one line.
  it("lays out an answer that is data, and shows one that only looks like it as it is", () => {
    const answer = (words: string) => shown({ messages: [asked("Judge it", 0), answered(words, 9)], items: [] });
    answer('{"score":90,"problems":["Too long"]}')
      .expect(attr("data-code-title")).toHaveText("json")
      .expect(tag("pre")).toHaveText('{ "score": 90, "problems": [ "Too long" ] }');
    answer("[The notes](https://example.com/notes) say more.").expect(tag("pre")).toBeAbsent().expect(tag("a")).toHaveText("The notes");
    answer("").expect(text("The answer is empty.")).toExist();
  });

  it("shows the pictures and videos that came with a message", () => {
    const file = (artifactId: string, mimeType: string) => ({ artifactId, mimeType, mediaUrl: `/media/${artifactId}`, filename: `${artifactId}.bin`, bytes: 2048, sha256: "" });
    shown({ messages: [wrote("Like this", 0, { attachments_json: JSON.stringify([file("shore", "image/png"), file("waves", "video/mp4")]) })], items: [] })
      .expect(tag("img")).toHaveAttributes({ src: "/media/shore", alt: "shore.bin" })
      .expect(tag("video")).toHaveAttributes({ src: "/media/waves", preload: "metadata" });
  });

  it("offers to go on from an answer in a copy, by the conversation that gave it", () => {
    const messages = [wrote("One", 0), answered("First", 9, { session_id: "s0", turn_index: 3 }), wrote("Two", 20), answered("Second", 29)];
    const copy = button("Go on from here in a copy");
    const scene = shown({ messages, items: [] }).expect(copy).toHaveCount(2);
    scene.click(copy.pipe(inside(attr("data-key", "assistant-9")))).emitted(AgentThreadEvents.AskedToCopy({ sessionId: "s0", turnIndex: 3, at: at(9) }));
    shown({ messages, items: [] }, { canCopy: false }).expect(copy).toBeAbsent();
  });
});

describe("what the agent did", () => {
  it("is folded under how long it took, and opens step by step", () => {
    const step = button(/^Ran pnpm test/);
    const group = button(/^Ran 2 commands/);
    shown(worked(ran("ls", 2, 3, "notes.md"), ran("pnpm test --run", 4, 34, "2 passed")))
      .expect(turn).toHaveText("Worked for 58s").expect(turn).toHaveAttribute("aria-expanded", "false").expect(group).toBeAbsent()
      .click(turn).expect(group).toExist().expect(step).toBeAbsent()
      .click(group).expect(step).toHaveText(/^Ran pnpm test --run30s$/).expect(text("2 passed")).toBeAbsent()
      .click(step).expect(role("region", { name: "Output" })).toHaveText("2 passed").expect(text("$ pnpm test --run")).toExist()
      .click(turn).expect(step).toBeAbsent();
  });

  it("shows a step that nothing stands beside without a group around it", () => {
    shown(worked(ran("ls", 2, 3, "notes.md"))).click(turn).expect(button(/^Ran ls/)).toExist().expect(attr("data-work-group")).toBeAbsent();
  });

  it("shows the first of many steps, and the others when asked", () => {
    const commands = Array.from({ length: 12 }, (_, index) => ran(`echo ${index + 1}`, index + 2, index + 3));
    const steps = attr("data-work-step");
    shown(worked(...commands)).click(turn).click(button("Ran 12 commands")).expect(steps).toHaveCount(8).click(button("Show 4 more")).expect(steps).toHaveCount(12).expect(button(/^Show/)).toBeAbsent();
  });

  it("says what failed, and shows why", () => {
    const failed = ran("pnpm build", 4, 5, "error: no such file", { status: "failed" });
    shown(worked(ran("ls", 2, 3), failed))
      .click(turn).expect(button(/^Ran 2 commands/)).toHaveText("Ran 2 commands1 failed")
      .click(button(/^Ran 2 commands/)).expect(button(/^Failed pnpm build/)).toHaveAttribute("data-work-state", "failed")
      .click(button(/^Failed pnpm build/)).expect(role("region", { name: "Output" })).toHaveText("error: no such file");
  });

  it("shows what an edit changed, line by line", () => {
    const edit = called("Edit", { file_path: "/work/tides.md", old_string: "High tide\nat noon", new_string: "High tide\nat one\ntoday" }, 2, 3, "The file was changed.");
    const changes = role("region", { name: "Changes" });
    shown(worked(edit))
      .click(turn).expect(button(/^Edited tides\.md/)).toHaveText("Edited tides.md+2\u221211.0s")
      .click(button(/^Edited tides\.md/)).expect(changes).toHaveText(/High tide.*at noon.*at one.*today/).expect(text("/work/tides.md")).toExist();
  });

  it("shows what any other tool was given and what it answered, and says when nobody kept that", () => {
    const search = called("mcp__notes__find", { query: "tides", most: 3 }, 2, 3, "Two notes");
    // Before the answers of Claude's tools were kept, what a tool was given stood in their place.
    const old = did("mcp_tool_call", 4, 5, { id: "old", title: "WebFetch", payload_json: '{"tool":"WebFetch"}', detail_text: '{"url":"https://example.com/tides"}' });
    shown(worked(search, old))
      .click(turn).click(button(/^Used find from notes/))
      .click(button(/^Used find from notes1\.0s/)).expect(text("query: tides")).toExist().expect(text("most: 3")).toExist().expect(role("region", { name: "Output" })).toHaveText("Two notes")
      .click(button(/^Opened example\.com\/tides/)).expect(text("What came of it was not kept.")).toExist();
  });

  it("shows a thought as the agent wrote it", () => {
    shown(worked(thought("**The notes**\n\nI need *them* first.", 2, 3))).click(turn).click(button(/^The notes/)).expect(tag("em")).toHaveText("them");
  });

  it("marks where the agent summed up what came before, also while the work is folded away", () => {
    shown(worked(ran("ls", 2, 3), did("context_compaction", 5, 5))).expect(rowsOf("compacted")).toHaveText("Context compacted").expect(button(/^Ran ls/)).toBeAbsent();
  });
});

describe("how it stands", () => {
  const working: AgentConversation = { messages: [asked("Write a draft", 0)], items: [answerPlace(1, null), ran("ls", 2, 3), ran("pnpm test", 4, null)] };

  it("tells what goes on now, and since when", () => {
    const live = shown(working, { isLive: true });
    live.expect(rowsOf("turn")).toHaveText("Working").expect(button(/^Running pnpm test/)).toHaveAttribute("data-work-state", "live");
    live.subscription("workbench/ThreadClock", { _tag: "Ticked", now: Date.parse(at(13)) }).expect(rowsOf("turn")).toHaveText("Working for 12s");
    shown({ ...working, items: [answerPlace(1, null)] }, { isLive: true }).expect(rowsOf("thinking")).toHaveText("Thinking");
  });

  // In data from before a worker ended what an agent left open, every such step is still told as going on.
  it("shows nothing as going on once nobody works on it", () => {
    const stuck = [ran("ls", 2, null), ran("pnpm test", 4, null)];
    shown(worked(...stuck)).click(turn).click(button("Ran 2 commands")).expect(attr("data-work-state", "live")).toBeAbsent().expect(button(/^Running/)).toBeAbsent();
    shown({ ...working, items: [answerPlace(1, null), ...stuck] })
      .expect(rowsOf("turn")).toHaveText("Stopped after 3.0s").expect(attr("data-work-state", "live")).toBeAbsent().expect(rowsOf("thinking")).toBeAbsent();
  });

  it("says why the agent stopped before it was done, and what the control plane noted", () => {
    const error = did("dynamic_tool_call", 8, 8, { title: "Agent error", detail_text: "The connection was lost", status: "failed" });
    const messages = [asked("Write a draft", 0), answered("The connection was lost", 9, { metadata_json: '{"failedForNow":true}' }), noted("The run was sent back to draft.", 20)];
    shown({ messages, items: [answerPlace(1, 9, "", { status: "failed", title: "Agent error" }), error] })
      .expect(attr("data-turn-error")).toHaveText("The agent stopped before it was doneThe connection was lost")
      .expect(rowsOf("note")).toHaveText("The run was sent back to draft.")
      .expect(saidBy("agent")).toBeAbsent();
  });
});

describe("before there is anything to read", () => {
  const busy = new WorkbenchApiError({ status: 503, message: "The control plane is busy", path: "/v1" });
  const nothing: AgentConversation = { messages: [], items: [] };

  it("says that it loads, that it failed and why, or that nothing was said yet", () => {
    start().expect(role("status", { name: "Loading the conversation" })).toExist();
    start().loadFailed("conversation", busy)
      .expect(role("alert")).toHaveText(/The conversation could not be loadedThe control plane is busy/)
      .click(button("Try again")).expectHas(refresh("conversation"));
    shown(nothing).expect(text("Nothing said yet")).toExist().expect(text("The agent has just begun.")).toExist();
  });

  it("keeps what it has when only the newest could not be loaded, and says so", () => {
    shown(worked()).loadFailed("conversation", busy).expect(text("Here it is")).toExist().expect(role("alert")).toHaveText(/What is new could not be loaded: The control plane is busy/);
  });
});

describe("a long thread", () => {
  const conversation = worked(ran("ls", 2, 3));
  const list = (scene: ReturnType<typeof shown>, atEnd: boolean) =>
    scene.childEmit(VirtualList, VirtualListEvents.Scrolled({ first: 0, last: 2, atStart: false, atEnd, offset: 0, height: 400, length: 900, firstOffset: 0, scrolling: false }));

  it("offers the way back to its end while the reader is somewhere else", () => {
    const toEnd = button("Scroll to end");
    const away = list(shown(conversation).expect(toEnd).toBeAbsent(), false).expect(toEnd).toExist().click(toEnd);
    list(away, true).expect(toEnd).toBeAbsent();
  });

  it("takes a person to the message that they sent, and nobody to one from somewhere else", () => {
    const before = [asked("Write a draft", 0), answered("Here it is", 9)];
    const after = [...before, wrote("Shorter, please", 20)];
    // The list is the first of the parts, and goes to its end whenever this id changes.
    const goesBy = (messages: AgentConversation["messages"], hasSent: boolean, id: number) =>
      expect(Scene.children(shown({ messages, items: [] }, { hasSent }).view).slice(0, 1).map(({ props }) => ({ props }))).toMatchObject([{ props: { scrollTo: { id } } }]);
    goesBy(before, true, 0);
    goesBy(after, true, 1);
    goesBy(after, false, 0);
  });

  it("draws only what can be seen, whatever its length", () => {
    const messages = Array.from({ length: 300 }, (_, index) => [wrote(`Question ${index}`, index * 10), answered(`Answer ${index}`, index * 10 + 9)]).flat();
    const scene = shown({ messages, items: [] });
    expect(scene.all(attr("data-thread-row")).length).toBeLessThan(80);
    scene.expect(text("Answer 299")).toExist().expect(text("Question 0")).toBeAbsent();
  });
});
