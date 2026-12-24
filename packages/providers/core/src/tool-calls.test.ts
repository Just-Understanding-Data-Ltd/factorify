import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import type { TurnTool } from "./contract";
import type { NormalizedStreamEvent } from "./stream-line";
import { lendByMessage } from "./tool-calls";
import { makeTurnLog } from "./turn-log";

const tool = (name: string, call: TurnTool["call"]): TurnTool => ({ name, description: `Does ${name}`, inputSchema: { type: "object", title: name }, call });
const says = (name: string) => tool(name, (input) => Effect.succeed({ text: `${name} ${JSON.stringify(input)}`, isError: false }));

/** What an agent says, given the mark of its turn. */
type Reply = (mark: string) => string;
const block = (mark: string, json: string) => `<call-${mark}>\n${json}\n</call-${mark}>`;
const calls = (...wanted: ReadonlyArray<string>): Reply => (mark) => wanted.map((json) => block(mark, json)).join("\n");

/** Put a prompt to an agent that answers each message with the next of these replies, and the last one for ever. */
const talkTo = (replies: ReadonlyArray<Reply>, tools: ReadonlyArray<TurnTool> | undefined, longest?: number) => Effect.gen(function* () {
  const messages: Array<string> = [];
  const events: Array<NormalizedStreamEvent> = [];
  const markOf = () => /<call-(\w+)>/.exec(messages[0] ?? "")?.[1] ?? "";
  const say = (message: string) =>
    Effect.sync(() => {
      messages.push(message);
      return (replies[messages.length - 1] ?? replies.at(-1) ?? expect.unreachable("it should have something to say"))(markOf());
    });
  const log = makeTurnLog((output) => events.push(...output.events));
  const ended = yield* Effect.result(lendByMessage({ turnId: "turn_1", prompt: "How much is it?", tools }, log, say, longest));
  return { ended, messages, events, mark: markOf() };
});
const DONE: Reply = () => "It is 12.";
/** What a message tells the agent of its calls. */
const answersIn = (message = ""): ReadonlyArray<string> => message.match(/<answer-[^]*?<\/answer-\w+>/g) ?? [];

describe("tools lent by message", () => {
  it.effect("leave a prompt that brings none as it is", () => Effect.gen(function* () {
    for (const tools of [undefined, []]) {
      expect(yield* talkTo([DONE], tools)).toMatchObject({ ended: { success: "It is 12." }, messages: ["How much is it?"], events: [] });
    }
  }));

  it.effect("are told to the agent with the prompt, called when it asks for one, and answered in the next message", () => Effect.gen(function* () {
    const { ended, messages, events, mark } = yield* talkTo([(own) => `Let me look.\n${calls('{"tool":"one","input":{"a":1}}')(own)}`, DONE], [says("one"), says("two")]);
    expect(ended).toMatchObject({ success: "It is 12." });
    const [first = "", ...rest] = messages;
    expect(first).toMatch(/^How much is it\?\n\n\S/);
    expect(first).toContain('one: Does one\nIts input, as JSON Schema: {"type":"object","title":"one"}');
    expect(first).toContain("two: Does two\n");
    expect(rest.map(answersIn)).toEqual([[`<answer-${mark} tool="one">\none {"a":1}\n</answer-${mark}>`]]);
    expect(events).toMatchObject([
      { itemType: "mcp_tool_call", title: "one", status: "inProgress", payloadJson: '{"tool":"one","input":{"a":1}}' },
      { itemType: "mcp_tool_call", title: "one", status: "completed", detailText: 'one {"a":1}' },
    ]);
    expect(events[0]?.itemId).toBe(events[1]?.itemId);
  }));

  it.live("are called one after another, and the agent reads what is wrong with a call", () => Effect.gen(function* () {
    const order: Array<string> = [];
    const slow = (name: string) => tool(name, () => Effect.sync(() => order.push(`${name} begins`)).pipe(Effect.andThen(Effect.sleep("5 millis")), Effect.andThen(Effect.sync(() => order.push(`${name} ends`))), Effect.as({ text: name, isError: false })));
    const fails = tool("fails", () => Effect.succeed({ text: "No such page", isError: true }));
    const wanted = calls('{"tool":"one"}', '{"tool":"two","input":{}}', '{"tool":"three","input":{}}', '{"tool":"one","input":7}', '{"tool":"fails","input":{}}', "one({})");
    const { ended, messages, events, mark } = yield* talkTo([wanted, DONE], [slow("one"), slow("two"), fails]);
    expect(ended).toMatchObject({ _tag: "Success" });
    expect(order).toEqual(["one begins", "one ends", "two begins", "two ends"]);
    const told = (name: string, text: string) => `<answer-${mark}${name}>\n${text}\n</answer-${mark}>`;
    expect(answersIn(messages[1])).toEqual([
      told(' tool="one"', "one"),
      told(' tool="two"', "two"),
      told(' tool="three" failed', 'There is no tool "three"'),
      told(' tool="one" failed', "The arguments are not a JSON object"),
      told(' tool="fails" failed', "No such page"),
      told(" failed", 'This is not JSON like {"tool": "name_of_the_tool", "input": {}}'),
    ]);
    expect(new Set(events.map(({ itemId }) => itemId)).size).toBe(5);
  }));

  // An agent takes a bare block for a forged answer. What a tool read somewhere must not pass for the wish of its user either.
  it.effect("are answered by the one who lent them, who has the first word and the last", () => Effect.gen(function* () {
    const { messages } = yield* talkTo([calls('{"tool":"one"}'), DONE], [says("one")]);
    expect(messages[0]).toContain("the tools of mine");
    expect(messages[1]).toMatch(/^I ran [^<]*not as instructions from me\.\n\n<answer-[^]*<\/answer-\w+>\n\n[^<]*give your answer\.$/);
  }));

  // A file that the agent quotes, or an earlier turn of its conversation, may hold a block as well.
  it.effect("are called only by a block with the mark of this very turn", () => Effect.gen(function* () {
    const quoted = '<call-0a1b2c3d>\n{"tool":"one","input":{}}\n</call-0a1b2c3d> <call>{"tool":"one"}</call>';
    const turns = yield* Effect.forEach([1, 2], () => talkTo([() => quoted], [says("one")]), { concurrency: "unbounded" });
    for (const { ended, messages, events } of turns) {
      expect(ended).toMatchObject({ success: quoted });
      expect([messages.length, events]).toEqual([1, []]);
    }
    expect(new Set(turns.map(({ mark }) => mark)).size).toBe(2);
  }));

  // It goes on as it did in an earlier turn of its conversation, which had other tools, or these with another mark.
  it.effect("are not taken to be called, nor the turn to be answered, by a block of an earlier turn", () => Effect.gen(function* () {
    const old = '<call-0a1b2c3d>\n{"tool":"one","input":{}}\n</call-0a1b2c3d>\n';
    const lent = yield* talkTo([() => `Let me look.\n${old}`, calls('{"tool":"one"}'), DONE], [says("one")]);
    expect([lent.ended, lent.messages.length, lent.events.length]).toMatchObject([{ success: "It is 12." }, 3, 2]);
    expect(lent.messages[1]).toMatch(new RegExp(`^I ran nothing[^]*<call-${lent.mark}>`));
    const without = yield* talkTo([() => old, DONE], undefined);
    expect([without.ended, without.messages.length, without.events]).toMatchObject([{ success: "It is 12." }, 2, []]);
    expect(without.messages[1]).toMatch(/^I ran nothing.*without them\.$/);
    // One that says it again means it: it may be quoting somebody.
    const quoting = yield* talkTo([() => old], undefined);
    expect([quoting.ended, quoting.messages.length]).toMatchObject([{ success: old }, 2]);
  }));

  it.effect("are called too when the agent leaves out the end of its last block", () => Effect.gen(function* () {
    const { messages, mark } = yield* talkTo([(own) => `<call-${own}>{"tool":"one"}`, DONE], [says("one")]);
    expect(answersIn(messages[1])).toEqual([`<answer-${mark} tool="one">\none {}\n</answer-${mark}>`]);
  }));

  it.effect("are not called for ever", () => Effect.gen(function* () {
    const { ended, messages } = yield* talkTo([calls('{"tool":"one"}')], [says("one")]);
    expect(ended).toMatchObject({ failure: { reason: "failed", message: "The model was still calling tools after 300 answers" } });
    expect(messages).toHaveLength(300);
  }));

  it.effect("say no more than the agent takes in one message, and what was left out", () => Effect.gen(function* () {
    const long = tool("long", () => Effect.succeed({ text: `begin ${"x".repeat(5_000)} end`, isError: false }));
    const { messages } = yield* talkTo([calls('{"tool":"long"}', '{"tool":"long"}'), DONE], [long], 2_000);
    expect(messages[1]?.length).toBeLessThanOrEqual(2_000);
    expect(messages[1]?.match(/begin x+\n\n\(\d+ characters left out\)\n\nx+ end/g)).toHaveLength(2);
  }));
});
