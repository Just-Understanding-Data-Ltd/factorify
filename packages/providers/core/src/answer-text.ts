/** What an agent is told of the JSON it has to answer with, and where that is in what it said. */
import { Option, Schema } from "effect";

const wholeJson = Schema.decodeOption(Schema.fromJsonString(Schema.Json));
/**
 * The places in an answer that may hold its JSON, in their order. A model often wraps it in a sentence or a code
 * fence, where a footnote or a link has brackets too.
 */
export const jsonIn = (answer: string): readonly [string, ...ReadonlyArray<string>] => {
  const place = (open: string, close: string) => ({ start: answer.indexOf(open), end: answer.lastIndexOf(close) + 1 });
  const [first, second] = [place("{", "}"), place("[", "]")].filter(({ start, end }) => start >= 0 && end > start).sort((a, b) => a.start - b.start);
  if (!first) return [answer.replaceAll(/^\s*```\w*|```\s*$/g, "")];
  const text = answer.slice(first.start, first.end);
  // What is inside JSON that is whole is a part of the answer, and not the answer.
  return second && (second.end > first.end || Option.isNone(wholeJson(text))) ? [text, answer.slice(second.start, second.end)] : [text];
};

/** What a prompt says of the JSON that an answer has to be. */
export const askedToFit = (schema: Schema.Top): string => `Answer only with JSON that fits this JSON Schema:\n${JSON.stringify(Schema.toJsonSchemaDocument(schema))}`;

/** The first place in an answer that holds whole JSON, for a reader that tries one place only. The answer itself when there is none. */
export const wholeJsonIn = (answer: string): string => jsonIn(answer).find((place) => Option.isSome(wholeJson(place))) ?? answer;

/**
 * The first JSON snippet in an answer that fits `schema`, so a bracketed footnote before the real object
 * is skipped instead of failing decoding. Falls back to `wholeJsonIn` so structured-output errors still see
 * what the model wrote.
 */
export const jsonFitting = (answer: string, schema: Schema.Top): string => {
  const fits = Schema.is(Schema.toEncoded(schema));
  return (
    jsonIn(answer).find((place) => Option.match(wholeJson(place), { onNone: () => false, onSome: fits })) ?? wholeJsonIn(answer)
  );
};
