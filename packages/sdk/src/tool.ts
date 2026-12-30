/** Tools: a workflow's own functions, which an agent may call while it answers a step's question. */
import type { ToolAnswer, TurnTool } from "@factorify/provider-core";
import { Effect, Option, Schema, type Scope } from "effect";
import { describeFailure } from "./failure";
import { StepError } from "./journal";
import { StepContext } from "./runtime";
import { savedText, savedWith } from "./values";

export interface ToolOptions<I, IE, O, OE, E> {
  /** Tells the agent what the tool does and when to call it. */
  readonly description: string;
  /** What the agent gives it: an object, whose fields may have descriptions too. It is checked before `run` is called. */
  readonly input: Schema.Codec<I, IE>;
  /** The shape of an answer that is not text. The agent reads it as JSON. */
  readonly output?: Schema.Codec<O, OE>;
  /**
   * Answers a call. The agent is told of a failure and goes on, so the step does not fail with it. It may use
   * what a step's handler may, and is interrupted when the agent's time is up.
   *
   * An agent may call it more than once, at the same time too, and does so again when the step is tried again.
   * Every call within a step sees the same `idempotencyKey`: add what was asked for, to tell one call from another.
   */
  readonly run: (input: I) => Effect.Effect<string | NoInfer<O>, E, StepContext | Scope.Scope>;
}

/** A function an agent may call. It is code, so a run and a factory's listing keep only its name. */
export interface Tool {
  readonly name: string;
  /** The tool as an agent is lent it by the step that asks. */
  readonly lent: Effect.Effect<TurnTool, StepError, StepContext>;
}

const malformed = (message: string) => new StepError({ signature: "tool_malformed", message });

/** Every agent takes such a name, also with its own prefix before it. */
const isToolName = Schema.is(Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/))));
const decodeObject = Schema.decodeUnknownOption(Schema.JsonObject);

/** The JSON Schema of an object, which is what an agent can give a tool; undefined for any other. */
const objectSchema = <I, IE>(input: Schema.Codec<I, IE>): Schema.JsonObject | undefined => {
  const { schema, definitions } = Schema.toJsonSchemaDocument(input);
  // Agents want an object at the top, and not a reference to one.
  const root = typeof schema["$ref"] === "string" ? definitions[schema["$ref"].replace("#/$defs/", "")] : schema;
  // How a struct without fields is described.
  if (root?.["not"] !== undefined) return { type: "object", properties: {} };
  if (root?.["type"] !== "object") return undefined;
  return Option.getOrUndefined(decodeObject(Object.keys(definitions).length > 0 ? { ...root, $defs: definitions } : root));
};

/** @deprecated Use `Tool.make` and `Toolkit.make` from `effect/ai` instead. */
export const Tool = <I, IE, E, O = never, OE = never>(name: string, { description, input, output, run }: ToolOptions<I, IE, O, OE, E>): Tool => ({
  name,
  lent: Effect.gen(function* () {
    const context = yield* Effect.context<StepContext>();
    if (!isToolName(name)) return yield* malformed(`A tool cannot be named "${name}": use at most 40 letters, digits and "_", with a letter first`);
    const inputSchema = objectSchema(input);
    if (inputSchema === undefined) return yield* malformed(`The input of the tool "${name}" must be an object with fields, such as Schema.Struct({ ... })`);
    const decode = Schema.decodeEffect(Schema.toCodecJson(input));
    const { encode } = output ? savedWith(output) : savedText;
    const refused = (text: string): ToolAnswer => ({ text, isError: true });
    return {
      name,
      description,
      inputSchema,
      call: (given) =>
        Effect.matchEffect(decode(given), {
          onFailure: ({ message }) => Effect.succeed(refused(`The input does not fit: ${message}`)),
          onSuccess: (value) =>
            Effect.scoped(run(value)).pipe(
              Effect.flatMap((answer) => (typeof answer === "string" ? Effect.succeed(answer) : Effect.map(encode(answer), (json) => JSON.stringify(json)))),
              Effect.map((text): ToolAnswer => ({ text, isError: false })),
              Effect.catchCause((cause) => Effect.succeed(refused(describeFailure(cause).message))),
              Effect.provideContext(context),
            ),
        }),
    };
  }),
});

/** The tools for one question. Two of one name could not be told apart. */
export const lendTools = (tools: ReadonlyArray<Tool>): Effect.Effect<ReadonlyArray<TurnTool>, StepError, StepContext> => {
  const twice = tools.find(({ name }, place) => tools.findIndex((other) => other.name === name) !== place);
  if (twice) return malformed(`The agent is given two tools named "${twice.name}"`);
  return Effect.forEach(tools, ({ lent }) => lent);
};
