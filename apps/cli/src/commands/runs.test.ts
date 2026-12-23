/** How a person names a run, on a real control plane. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { exampleVerticals, postJson, readJson } from "@factorify/control-plane/testing";
import { tempDir } from "@factorify/testing/testing";
import { Schema } from "effect";
import { expect, it } from "vitest";
import { open } from "./testing";

it("finds a proposal of better instructions by the beginning of its id too, which the list of runs leaves out", async () => {
  const dir = tempDir();
  writeFileSync(join(dir, "config.toml"), "[gepa]\nenabled = true\n");
  const verticalsDir = exampleVerticals({ approvalMode: "auto_approve", agents: [{ name: "writer", instructions: "Write." }], improve: { agents: ["writer"] } });
  const cp = await open({ dir, configPath: join(dir, "config.toml"), verticalsDir });
  await cp.post("/v1/bandits/arms", { factoryId: "example-editorial", slug: "base", configJson: "{}" });
  await cp.push("run_rivers", "Rivers of Europe");
  const attempt = await (await cp.worker()).take();
  await attempt.step("write");
  await attempt.end();
  await cp.post("/v1/annotations", { runId: "run_rivers", factoryId: "example-editorial", verdict: "bad", reviewer: "sam", note: "Dull" });
  const { runId } = await readJson(postJson(`${cp.base}/v1/proposals`, { factoryId: "example-editorial" }), Schema.Struct({ runId: Schema.String }));

  const beginning = runId.slice(0, 14);
  expect((await cp.cli("diagnose", beginning)).stdout).toContain(`${runId}  "Better instructions for writer in example-editorial"`);
  // What both kinds of run begin with is not enough.
  const several = await cp.cli("cancel", "run_");
  expect(several.stderr).toContain('Several runs begin with "run_"');
  expect(several.stderr).toContain(runId);
  expect(several.stderr).toContain("run_rivers");
  expect((await cp.cli("cancel", beginning)).stdout).toContain(`Cancelled "Better instructions for writer in example-editorial" (${runId})`);
});
