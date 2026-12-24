/** Loads verticals as a worker does, and then changes them and loads them again, as a process of its own. factory-code.test.ts starts it. */
import { writeFileSync } from "node:fs";
import type { AnyWorkflow } from "@factorify/sdk";
import { runWorkflow } from "@factorify/sdk/engine";
import { memoryRun, testHost } from "@factorify/sdk/testing";
import { Effect, Schema } from "effect";
import { loadWorkflows } from "../plugin-workflows";
import { unloadedIn } from "./unloaded";

const Reload = Schema.Struct({
  verticals: Schema.String,
  /** What is written before each load. */
  changes: Schema.Array(Schema.Array(Schema.Struct({ path: Schema.String, text: Schema.String }))),
  /** What its supervisor writes at last, before the process is killed. */
  leaves: Schema.optionalKey(Schema.Array(Schema.Struct({ path: Schema.String, text: Schema.String }))),
});
export type Reload = typeof Reload.Type;

/** What a run of the workflow ends with. */
const says = (workflow: AnyWorkflow | undefined) =>
  Effect.gen(function* () {
    if (workflow === undefined) return null;
    const run = memoryRun({ workflow, input: {} });
    yield* runWorkflow(workflow, { journal: run.claim(), host: testHost() });
    const outcome = run.outcome();
    return outcome?.ok ? outcome.value : null;
  });

const { verticals, changes, leaves = [] } = Schema.decodeSync(Schema.fromJsonString(Reload))(process.argv[2] ?? "");

await Effect.runPromise(
  Effect.gen(function* () {
    const { workflows: [first], supervised, problems } = yield* loadWorkflows(verticals);
    const [factory] = supervised;
    const [tool] = factory?.tools() ?? [];
    let current = first;
    const loads = yield* Effect.forEach(changes, (files) =>
      Effect.gen(function* () {
        for (const { path, text } of files) writeFileSync(path, text);
        const load = factory ? Effect.andThen(factory.check, factory.load) : Effect.fail("Nobody looks after it");
        const outcome = yield* Effect.match(load, {
          onFailure: (why) => why,
          onSuccess: ({ workflows: [renewed], use }) => {
            use();
            current = renewed;
            return "loaded";
          },
        });
        return { outcome, says: yield* says(current), before: yield* says(first), hasNewTools: factory?.tools()[0] !== tool };
      }),
    );
    for (const { path, text } of leaves) {
      if (factory) unloadedIn(factory.folder, factory.id).add(path, text);
      writeFileSync(path, text);
    }
    process.stdout.write(`\n${JSON.stringify({ factories: supervised.map(({ id, folder }) => ({ id, folder })), loads, ...(problems.length > 0 ? { problems } : {}) })}\n`);
  }),
);
