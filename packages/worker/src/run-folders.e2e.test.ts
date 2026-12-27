/** The working folders of runs on a worker's disk, end to end: a real control plane, a real worker, and an R2 on localhost. */
import { existsSync } from "node:fs";
import { runFolderPath } from "@factorify/application/control-plane/worker";
import { ArtifactSchema, command, humanReview, publishFile, step, workflow } from "@factorify/sdk";
import { fakeR2Config, must, openFakeR2 } from "@factorify/testing/testing";
import { Effect, Schema } from "effect";
import { expect, it, vi } from "vitest";
import { DEFAULT_AGENT_WORKSPACE_ROOT } from "./agent-bridge";
import { node, openLab, pluginOf } from "./testing";

const folderOf = (base: string, runId: string) => must(runFolderPath(DEFAULT_AGENT_WORKSPACE_ROOT, { controlPlaneUrl: base, runId }), "a folder");
const gone = (folder: string) => vi.waitFor(() => expect(existsSync(folder)).toBe(false), { timeout: 20_000, interval: 50 });

const Alerts = Schema.fromJsonString(Schema.Struct({ alerts: Schema.Array(Schema.Struct({ kind: Schema.String, detail: Schema.String })) }));

/**
 * A film is made and published, a person looks at it, and what they approved is sent out. The last step takes the
 * film from the control plane, as any step must that may run after its folder is gone, or on another machine.
 */
const filmFor = (lab: { readonly base: string }) =>
  workflow("film", { version: 1, input: Schema.Struct({}) }, (_, { runId }) =>
    Effect.gen(function* () {
      const film = yield* step("make", { success: ArtifactSchema }, command(["tee", "film.txt"], { stdin: "the film\n" }).pipe(Effect.andThen(publishFile("film.txt"))));
      yield* humanReview("approve");
      const address = `${lab.base}/v1/artifacts/${runId}/${film.uri.split("/").at(-1)}`;
      return yield* step("send", command(node(`fetch(process.argv[1]).then((res) => res.text()).then((film) => console.log(JSON.stringify({ film, stillThere: fs.existsSync("film.txt") })))`, address)));
    }),
  );

// @spec INV-WF-178
it("removes the folder of a run that waits for a person once its file is in R2, and the run is approved and ends all the same", async () => {
  const r2 = await openFakeR2();
  vi.stubGlobal("fetch", r2.fetch);
  const address = { base: "" };
  const film = filmFor(address);
  const lab = await openLab(pluginOf({ id: "films", workflow: film }), {
    r2Config: fakeR2Config,
    config: "[retry]\ninitial_interval_sec = 0\n\n[storage]\nrun_folder_minutes_while_waiting = 0.001\nrun_folder_minutes_after_end = 0.001\n",
  });
  address.base = lab.base;
  await lab.push("films", "run_film");
  await lab.work("one", { workflows: [film], queues: { agent: 1 }, tidyIntervalMs: 100 });
  await lab.until("run_film", "waiting-human-review");
  const folder = folderOf(lab.base, "run_film");

  await gone(folder);
  const made = must((await lab.entry("run_film", "make")).artifact, "the film");
  expect(made.uri).toMatch(/^r2:/);
  expect(await lab.download("run_film", made.sha256)).toBe("the film\n");

  await lab.review("run_film", { decision: "approved" });
  await lab.until("run_film", "passed");
  expect((await lab.entry("run_film", "send")).outcome).toEqual({ ok: true, value: JSON.stringify({ film: "the film\n", stillThere: false }) });
  // The last step worked in a folder of its own, which goes once the run is over.
  await gone(folder);
}, 60_000);

// @spec INV-WF-174
it("keeps the folder of a run that waits for a person when the settings do not say that it may go", async () => {
  const address = { base: "" };
  const film = filmFor(address);
  const lab = await openLab(pluginOf({ id: "films", workflow: film }));
  address.base = lab.base;
  await lab.push("films", "run_film");
  await lab.push("films", "run_other");
  await lab.work("one", { workflows: [film], queues: { agent: 1 }, tidyIntervalMs: 50 });
  await lab.until("run_film", "waiting-human-review");
  await lab.until("run_other", "waiting-human-review");
  // Long enough for many passes.
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(existsSync(folderOf(lab.base, "run_film"))).toBe(true);
}, 60_000);

// @spec INV-WF-179
it("takes no run while its disk has less free than it has to keep, and people are told", async () => {
  const address = { base: "" };
  const film = filmFor(address);
  // More than any disk has free.
  const lab = await openLab(pluginOf({ id: "films", workflow: film }), { config: "[retry]\ninitial_interval_sec = 0\n\n[storage]\nworker_min_free_gb = 1000000000\n" });
  address.base = lab.base;
  await lab.push("films", "run_film");
  await lab.work("one", { workflows: [film], queues: { agent: 1 }, tidyIntervalMs: 100 });
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  expect(await lab.view("run_film")).toMatchObject({ status: "queued", attempts: 0 });
  const { alerts } = Schema.decodeSync(Alerts)(await (await fetch(`${lab.base}/v1/alerts`)).text());
  expect(alerts.map(({ kind }) => kind)).toEqual(["worker_disk_full"]);
  expect(alerts[0]?.detail).toContain("[storage] worker_min_free_gb is 1000000000");
}, 60_000);
