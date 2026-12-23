import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { run, tempDir } from "@factorify/testing/testing";
import { expect, it } from "vitest";
import { createConfigStore } from "./config-store";
import { configWarnings, createConfiguredQueues } from "./configured-queues";
import { createQueue } from "./use-cases/queues";
import { getConfig } from "./use-cases/studio";
import { openUseCaseTestDeps } from "./use-cases/testing";

const open = async (...lines: ReadonlyArray<string>) => {
  const path = join(tempDir(), "config.toml");
  if (lines.length > 0) writeFileSync(path, lines.join("\n"));
  const { db, deps } = await run(openUseCaseTestDeps(await run(createConfigStore(path))));
  const messages = async () => (await run(configWarnings(deps))).map(({ line, message }) => `${line}: ${message}`);
  return { path, deps, messages, close: () => db.raw.close() };
};

it("has nothing to warn of after a first start", async () => {
  const { deps, messages, close } = await open();
  await run(createConfiguredQueues(deps));
  expect(await run(deps.execRepo.getQueue("default"))).toMatchObject({ kind: "intake", max_concurrency: 3, spend_cap_millicents: null });
  expect(await messages()).toEqual([]);
  close();
});

it("creates the queues of config.toml that are not there yet, as they are written", async () => {
  const { deps, messages, close } = await open("[[queues]]", 'id = "gpu"', 'kind = "resource"', "max_concurrency = 2", "spend_cap_millicents = 500");
  await run(createConfiguredQueues(deps));
  expect(await run(deps.execRepo.getQueue("gpu"))).toMatchObject({ kind: "resource", max_concurrency: 2, spend_cap_millicents: 500 });
  // Runs that name no queue go to this one.
  expect(await run(deps.execRepo.getQueue("default"))).toBeDefined();
  expect(await messages()).toEqual([]);
  close();
});

// The database decides what a queue may do, so editing its block in config.toml changed nothing and nobody was told.
it("says when a queue does something else than its block in config.toml says, and what changes it", async () => {
  const { path, deps, messages, close } = await open("[[queues]]", 'id = "default"', "max_concurrency = 5", 'max = "x"', "spend_cap_millicents = 100");
  await run(deps.execRepo.ensureQueue("default", 4));
  await run(createConfiguredQueues(deps));
  expect(await run(deps.execRepo.getQueue("default"))).toMatchObject({ max_concurrency: 4, spend_cap_millicents: null });
  expect(await messages()).toEqual([
    '3: queues.max_concurrency = 5 does nothing: the queue "default" is there already, with 4. This changes it: pnpm factorify cp queues.create --id default --maxConcurrency 5',
    "4: queues.max does nothing: there is no such setting.",
    '5: queues.spend_cap_millicents = 100 does nothing: the queue "default" is there already, with no cap. This changes it: pnpm factorify cp queues.create --id default --spendCapMillicents 100',
  ]);
  expect((await run(getConfig.run(deps, {}))).warnings).toHaveLength(3);

  await run(createQueue.run(deps, { id: "default", maxConcurrency: 5, spendCapMillicents: 100 }));
  expect(await messages()).toEqual([]);
  expect(readFileSync(path, "utf8")).toContain("max_concurrency = 5");
  close();
});

it("keeps this machine's own settings out of the answer, and says when the file has changed since", async () => {
  const { path, deps, close } = await open("[[machines]]", 'name = "builder"', 'ssh = "me@builder"', 'folder = "~/factorify"');
  const { config } = await run(getConfig.run(deps, {}));
  expect(config).not.toHaveProperty("machines");
  expect(config).not.toHaveProperty("controlPlane");
  expect(deps.configStore.isOutdated()).toBe(false);
  writeFileSync(path, "[spend]\nenforced = true\n");
  expect(deps.configStore.isOutdated()).toBe(true);
  close();
});

// The whole file was read again with the queue in it, so an edit nobody had restarted for came into force with it.
it("changes only the queue's own block, not the settings edited in the file since the start", async () => {
  const { path, deps, messages, close } = await open("[spend]", "enforced = false");
  writeFileSync(path, "[spend]\nenforced = true\n");
  await run(createQueue.run(deps, { id: "gpu", kind: "resource", maxConcurrency: 2 }));

  expect(deps.configStore.getConfig()).toMatchObject({ spend: { enforced: false }, queues: [{ id: "default" }, { id: "gpu", maxConcurrency: 2 }] });
  expect(await messages()).toEqual([]);
  expect(deps.configStore.isOutdated()).toBe(true);
  const written = readFileSync(path, "utf8");
  expect(written).toContain("enforced = true");
  expect(written).toContain('id = "gpu"');
  close();
});
