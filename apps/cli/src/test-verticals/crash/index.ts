/** A workflow for the tests that kill its worker or block it: it writes down each step it begins. */
import { command, definePlugin, step, workflow } from "@factorify/sdk";
import { Effect, Schema } from "effect";

/** Writes its name in `did`, then ends once the file `go` exists, or at once without one. It outlives a killed worker, but not the test. */
const noted = (name: string, did: string, go = "/") =>
  step(name, command(["/bin/sh", "-c", 'echo "$1" >> "$2"; while [ ! -e "$3" ] && [ -e "$2" ]; do sleep 0.05; done; echo "$1"', "sh", name, did, go]));

export const crash = workflow("crash", { version: 1, input: Schema.Struct({ did: Schema.String, go: Schema.String, blocks: Schema.optionalKey(Schema.Literal(true)) }) }, ({ did, go, blocks }) =>
  Effect.gen(function* () {
    if (blocks) {
      yield* noted("blocks", did);
      for (;;);
    }
    const parts = yield* Effect.all([noted("quick", did), noted("slow-1", did, go), noted("slow-2", did, go)], { concurrency: "unbounded" });
    const last = yield* noted("last", did);
    return [...parts, last].join(" ");
  }),
);

export default definePlugin({
  id: "crash",
  name: "Crash",
  factories: [{ id: "crashes", name: "Crashes", outputType: "text/markdown", workflow: crash, rubric: { passMark: 80, criteria: [] }, arms: [] }],
});
