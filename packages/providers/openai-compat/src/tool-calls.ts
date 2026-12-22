/** Tools as a chat completions service has them: offered by schema, asked for in pieces of a stream, answered by a message. */
import { lenient, type TurnLog, type TurnRequest, type TurnTool } from "@tx-agent-kit/provider-core";
import { Effect, Option, Schema } from "effect";

const CallPiece = Schema.Struct({
  index: lenient(Schema.Number),
  id: lenient(Schema.String),
  function: lenient(Schema.Struct({ name: lenient(Schema.String), arguments: lenient(Schema.String) })),
});
export const CallPieces = lenient(Schema.NullOr(Schema.Array(CallPiece)));

interface ToolCall {
  readonly id: string;
  readonly name: string;
  /** JSON, if the model wrote it well. */
  readonly input: string;
}

export const offer = (tools: ReadonlyArray<TurnTool> | undefined): Schema.JsonObject =>
  tools?.length
    ? { tools: tools.map(({ name, description, inputSchema }) => ({ type: "function", function: { name, description, parameters: inputSchema } })) }
    : {};

/** Puts the calls of one answer together. */
export const callsIn = () => {
  const calls: Array<{ readonly index: number | undefined; id: string; name: string; input: string }> = [];
  return {
    add: ({ index, id, function: called }: typeof CallPiece.Type): void => {
      // Some services number every call 0 and tell them apart by id alone.
      let call = calls.filter((each) => each.index === index && (!id || each.id === id)).at(-1);
      if (call === undefined) {
        call = { index, id: id || `call_${calls.length + 1}`, name: "", input: "" };
        calls.push(call);
      }
      call.name ||= called?.name ?? "";
      call.input += called?.arguments ?? "";
    },
    all: (): ReadonlyArray<ToolCall> => calls,
  };
};

const decodeInput = Schema.decodeOption(Schema.fromJsonString(Schema.JsonObject));

/** Call each tool, and answer with the messages that carry the conversation on. */
export const answerCalls = (
  { turnId, tools = [] }: TurnRequest,
  log: TurnLog,
  round: number,
  said: string,
  calls: ReadonlyArray<ToolCall>,
): Effect.Effect<ReadonlyArray<Schema.JsonObject>> =>
  Effect.map(
    Effect.forEach(
      calls,
      ({ id, name, input }, place) =>
        Effect.gen(function* () {
          const event = { itemId: `${turnId}_tool_${round}_${place + 1}`, itemType: "mcp_tool_call" as const, title: name || "Tool" };
          log.add({ events: [{ ...event, status: "inProgress", detailText: input }] });
          const tool = tools.find((each) => each.name === name);
          const given = decodeInput(input.trim() || "{}");
          const { text, isError } =
            tool === undefined
              ? { text: `There is no tool "${name}"`, isError: true }
              : Option.isNone(given)
                ? { text: "The arguments are not a JSON object", isError: true }
                : yield* tool.call(given.value);
          log.add({ events: [{ ...event, status: isError ? "failed" : "completed", detailText: text }] });
          return { role: "tool", tool_call_id: id, content: isError ? `Error: ${text}` : text };
        }),
      { concurrency: "unbounded" },
    ),
    (answers) => [
      { role: "assistant", content: said || null, tool_calls: calls.map(({ id, name, input }) => ({ id, type: "function", function: { name, arguments: input || "{}" } })) },
      ...answers,
    ],
  );
