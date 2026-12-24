/**
 * Loads a vertical and prints what it says as data, or why it does not load. A process of its own, because code that is
 * being changed may never end, or end the program that loads it.
 */
import { definitionOf, importPluginFile } from "@factorify/application/control-plane/worker";
import { Effect, Schema } from "effect";
import { CheckAnswer } from "./factory-code";

const [source = "", entryFile = ""] = process.argv.slice(2);
const { exported, problem } = await Effect.runPromise(importPluginFile({ source, entryFile }));
const answer = Schema.encodeSync(CheckAnswer)({ ...(problem === undefined ? {} : { problem }), definition: definitionOf(exported) });
// The code may have begun something that would keep this process.
process.stdout.write(`\n${answer}\n`, () => process.exit());
