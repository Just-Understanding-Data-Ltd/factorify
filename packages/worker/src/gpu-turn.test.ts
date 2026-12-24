/** The GPU for work outside a run, on a machine with a worker that wants it too. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "@effect/vitest";
import { workerQueue } from "@factorify/application/control-plane/worker";
import { tempDir } from "@factorify/testing/testing";
import { Effect, Exit, Fiber, Scope } from "effect";
import { beforeEach } from "vitest";
import { takeGpu } from "./gpu-turn";
import { openMachineShare } from "./machine-share";
import { makeQueueKeeper } from "./queue-keeper";

const film = workerQueue("film", { slots: 1, resource: "gpu", memoryGb: 20 });
let folder = "";
beforeEach(() => {
  folder = tempDir();
  vi.stubEnv("FACTORIFY_MACHINE_DIR", folder);
});

/** Something that asks for the GPU, and keeps it until it is told to leave. */
const asking = <A>(room: Effect.Effect<A, never, Scope.Scope>) => {
  const scope = Scope.makeUnsafe();
  const answer = Effect.runFork(room.pipe(Scope.provide(scope)));
  return {
    has: () => vi.waitFor(() => expect(answer.pollUnsafe()).toBeDefined(), { timeout: 4_000 }),
    waits: () => answer.pollUnsafe() === undefined,
    interrupt: () => Fiber.interrupt(answer),
    leave: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
};
const worker = () => makeQueueKeeper([film], { machine: openMachineShare(), lookAgainMs: 5 });
const command = (queue?: string) => {
  const told: Array<string> = [];
  return { told, ...asking(takeGpu({ queue, memoryGb: 4, onWait: () => told.push("waits"), onTrouble: (message) => told.push(message) })) };
};

// @spec INV-WF-103
it("is taken as a step takes it: a worker's step waits for it, and it waits for that step", async () => {
  const first = command();
  await first.has();
  const step = asking(worker().room(["film"], true));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect([first.told, step.waits()]).toEqual([[], true]);
  const second = command();
  await vi.waitFor(() => expect(second.told).toEqual(["waits"]));
  await first.leave();
  await step.has();
  expect(second.waits()).toBe(true);
  await step.leave();
  await second.has();
  await second.leave();
});

// @spec INV-WF-103
it.effect("is a slot of one of the workers' queues, so it waits for a step there, however long that has left the GPU idle", () => Effect.gen(function* () {
  const sinceMs = Date.now() - 60_000;
  const running = ["film", "gpu:heavy"].map((name) => ({ sinceMs, queues: [workerQueue(name, { slots: 1, resource: "gpu" })] }));
  writeFileSync(join(folder, `${process.pid}-worker.json`), JSON.stringify({ renewedAtMs: Date.now(), running, waiting: [] }));
  for (const each of [command("film"), command()]) {
    yield* Effect.promise(() => vi.waitFor(() => expect(each.told).toEqual(["waits"])));
    expect(each.waits()).toBe(true);
    yield* each.interrupt();
  }
}));

it("is wanted no more by whoever stops waiting", async () => {
  const step = asking(worker().room(["film"], true));
  await step.has();
  const gone = command();
  await vi.waitFor(() => expect(gone.told).toEqual(["waits"]));
  await Effect.runPromise(gone.interrupt());
  await step.leave();
  expect(openMachineShare().others()).toEqual({ running: [], waiting: [], isDeciding: false });
});
