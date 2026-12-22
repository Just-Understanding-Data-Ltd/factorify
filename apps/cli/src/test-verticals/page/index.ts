/** A workflow that publishes one file. */
import { ArtifactSchema, command, defineFactory, definePlugin, publishFile, step, workflow } from "@tx-agent-kit/sdk";
import { Effect, Schema } from "effect";

export const page = workflow("page", { version: 1, input: Schema.Struct({}) }, () =>
  step("page", { success: ArtifactSchema }, command(["tee", "page.md"], { stdin: "# Tea\n" }).pipe(Effect.andThen(publishFile("page.md")))),
);

export default definePlugin({
  id: "page",
  name: "Page",
  factories: [defineFactory({ id: "pages", name: "Pages", outputType: "text/markdown", workflow: page, rubric: { passMark: 80, criteria: [] }, arms: [] })],
});
