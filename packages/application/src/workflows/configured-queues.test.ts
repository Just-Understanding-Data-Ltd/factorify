import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "@effect/vitest";
import { tempDir } from "@factorify/testing/testing";
import { Effect } from "effect";
import { createConfigStore } from "../platform/config-store";
import { configWarnings, createConfiguredQueues } from "./configured-queues";
import { createQueue } from "../features/queues/use-cases";
import { getConfig } from "../features/studio/use-cases";
import { addQueue, openUseCaseTestDeps } from "../platform/testing";

const open = (...lines: ReadonlyArray<string>) => Effect.gen(function* () {
  const path = join(tempDir(), "config.toml");
  if (lines.length > 0) writeFileSync(path, lines.join("\n"));
  const { deps } = yield* openUseCaseTestDeps(yield* createConfigStore(path));
  const messages = () => Effect.map(configWarnings(deps), (rows) => rows.map(({ line, message }) => `${line}: ${message}`));
  return { path, deps, messages };
});

it.effect("has nothing to warn of after a first start", () => Effect.gen(function* () {
  const { deps, messages } = yield* open();
  yield* createConfiguredQueues(deps);
  expect(yield* deps.dispatch.getQueue("default")).toMatchObject({ kind: "intake", max_concurrency: 3, spend_cap_millicents: null });
  expect(yield* messages()).toEqual([]);
}));

it.effect("creates the queues of config.toml that are not there yet, as they are written", () => Effect.gen(function* () {
  const { deps, messages } = yield* open("[[queues]]", 'id = "gpu"', 'kind = "resource"', "max_concurrency = 2", "spend_cap_millicents = 500");
  yield* createConfiguredQueues(deps);
  expect(yield* deps.dispatch.getQueue("gpu")).toMatchObject({ kind: "resource", max_concurrency: 2, spend_cap_millicents: 500 });
  // Runs that name no queue go to this one.
  expect(yield* deps.dispatch.getQueue("default")).toBeDefined();
  expect(yield* messages()).toEqual([]);
}));

// The database decides what a queue may do, so editing its block in config.toml changed nothing and nobody was told.
it.effect("says when a queue does something else than its block in config.toml says, and what changes it", () => Effect.gen(function* () {
  const { path, deps, messages } = yield* open("[[queues]]", 'id = "default"', "max_concurrency = 5", 'max = "x"', "spend_cap_millicents = 100");
  yield* addQueue(deps, "default", 4);
  yield* createConfiguredQueues(deps);
  expect(yield* deps.dispatch.getQueue("default")).toMatchObject({ max_concurrency: 4, spend_cap_millicents: null });
  expect(yield* messages()).toEqual([
    '3: queues.max_concurrency = 5 does nothing: the queue "default" is there already, with 4. This changes it: pnpm factorify cp queues.create --id default --maxConcurrency 5',
    "4: queues.max does nothing: there is no such setting.",
    '5: queues.spend_cap_millicents = 100 does nothing: the queue "default" is there already, with no cap. This changes it: pnpm factorify cp queues.create --id default --spendCapMillicents 100',
  ]);
  expect((yield* getConfig.run(deps, {})).warnings).toHaveLength(3);

  yield* createQueue.run(deps, { id: "default", maxConcurrency: 5, spendCapMillicents: 100 });
  expect(yield* messages()).toEqual([]);
  expect(readFileSync(path, "utf8")).toContain("max_concurrency = 5");
}));

it.effect("keeps this machine's own settings out of the answer, and says when the file has changed since", () => Effect.gen(function* () {
  const { path, deps } = yield* open("[[machines]]", 'name = "builder"', 'ssh = "me@builder"', 'folder = "~/factorify"');
  const { config } = yield* getConfig.run(deps, {});
  expect(config).not.toHaveProperty("machines");
  expect(config).not.toHaveProperty("controlPlane");
  expect(deps.configStore.isOutdated()).toBe(false);
  writeFileSync(path, "[spend]\nenforced = true\n");
  expect(deps.configStore.isOutdated()).toBe(true);
}));

// Settings that are read only at the start would otherwise differ from those that are read at each use.
it.effect("changes only the queue's own block, not the settings edited in the file since the start", () => Effect.gen(function* () {
  const { path, deps, messages } = yield* open("[spend]", "enforced = false");
  writeFileSync(path, "[spend]\nenforced = true\n");
  yield* createQueue.run(deps, { id: "gpu", kind: "resource", maxConcurrency: 2 });

  expect(deps.configStore.getConfig()).toMatchObject({ spend: { enforced: false }, queues: [{ id: "default" }, { id: "gpu", maxConcurrency: 2 }] });
  expect(yield* messages()).toEqual([]);
  expect(deps.configStore.isOutdated()).toBe(true);
  const written = readFileSync(path, "utf8");
  expect(written).toContain("enforced = true");
  expect(written).toContain('id = "gpu"');
}));

it.effect("says when a block is for a provider that nobody added, and whom there is", () => Effect.gen(function* () {
  const { deps, messages } = yield* open("[[providers]]", 'id = "claude"', "reserve_floor_pct = 20", "[[providers]]", 'id = "cluade"', "reserve_floor_pct = 20");
  yield* deps.providerCredentials.ensureDefaults();
  expect(yield* messages()).toEqual([expect.stringMatching(/^5: providers\.id = "cluade" does nothing: there is no such provider\. There are .*claude.*\.$/)]);
}));
