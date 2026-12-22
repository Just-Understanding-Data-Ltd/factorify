/** An agent's answer as data: described to the agent, checked when it comes back, and typed from there on. */
import { Effect, Schema } from "effect";
import { type AgentAsk, StepError } from "./journal";
import type { StepContext } from "./runtime";
import { agent } from "./step";

/** The JSON in an answer that may wrap it in a sentence or a code fence. */
const jsonIn = (answer: string): string => {
  const start = answer.search(/[{[]/);
  return start < 0 ? answer : answer.slice(start, Math.max(answer.lastIndexOf("}"), answer.lastIndexOf("]")) + 1);
};

/**
 * Ask an agent for data. The prompt is followed by the shape to answer in, and the answer is checked
 * against `schema`, so the next step is given a typed value rather than text. An answer that does not
 * fit is tried again.
 */
export const agentJson = <A, I>(schema: Schema.Codec<A, I>, ask: AgentAsk): Effect.Effect<A, StepError, StepContext> => {
  const decode = Schema.decodeEffect(Schema.fromJsonString(Schema.toCodecJson(schema)));
  const shape = JSON.stringify(Schema.toJsonSchemaDocument(schema));
  return agent({ ...ask, prompt: `${ask.prompt}\n\nAnswer only with JSON that fits this JSON Schema:\n${shape}` }).pipe(
    Effect.flatMap((answer) =>
      decode(jsonIn(answer)).pipe(
        Effect.mapError(
          ({ message }) =>
            new StepError({ signature: "answer_does_not_fit", message: `The agent's answer does not fit its schema: ${message}`, retryable: true }),
        ),
      ),
    ),
  );
};
