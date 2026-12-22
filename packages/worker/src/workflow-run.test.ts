/** What is left to report after one attempt, by how it ended. */
import type { RunJournal } from "@factorify/sdk";
import { type runWorkflow, workflowRegistry } from "@factorify/sdk/engine";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { makeControlPlaneClient } from "./client";
import { makeQueueKeeper } from "./queue-keeper";
import { makeOwedSpendStore } from "./owed-spend";
import { claimedRun, type FakeAnswer, fakeControlPlanes, tea } from "./test-support";
import { runWorkflowAttempt } from "./workflow-run";

const fake = fakeControlPlanes();

const attempt = async (
  engine: typeof runWorkflow,
  answers: (operation: string) => FakeAnswer | undefined = () => undefined,
  signal = new AbortController().signal,
  queues = makeQueueKeeper([]),
) => {
  const cp = await fake(answers);
  return Effect.runPromise(
    runWorkflowAttempt({
      run: claimedRun("run_a"),
      registry: await Effect.runPromise(workflowRegistry([tea])),
      runWorkflow: engine,
      client: makeControlPlaneClient({ baseUrl: cp.url, bearerToken: "t", workerId: "w1" }),
      runtime: {},
      queues,
      signal,
      spendLimits: undefined,
      owedSpend: makeOwedSpendStore(cp.url, "w1"),
      retryBaseMs: 1,
      onPlaced: () => undefined,
    }),
  );
};
const saves = (journal: RunJournal) =>
  journal.finishStep({ name: "film", kind: "step", outcome: { ok: true, value: 1 }, durationMs: 1, costMillicents: 35, providerId: "fake" });

describe("an attempt", () => {
  it("still owes the cost of a step the control plane did not take", async () => {
    const { owed } = await attempt(
      (_, { journal }) => Effect.as(Effect.ignore(saves(journal)), { end: "cancelled" as const }),
      (operation) => (operation === "finish-step" ? { status: 400 } : undefined),
    );
    expect(owed).toMatchObject([{ stageId: "film", costMillicents: 35, providerId: "fake" }]);
  });

  it.each([
    [503, { errorSignature: "journal_unavailable", retryable: true }],
    [400, { errorSignature: "journal_refused" }],
  ])("may be tried again after an outage, and not after a refusal: %s", async (status, expected) => {
    const { outcome } = await attempt(
      (_, { journal }) => Effect.as(journal.open, { end: "cancelled" as const }),
      () => ({ status }),
    );
    expect(outcome).toMatchObject(expected);
    expect(outcome?.retryable).toBe(status === 503 ? true : undefined);
  });

  // @spec INV-WF-070
  it.each([
    ["is over", () => Effect.succeed({ end: "cancelled" as const })],
    ["is stopped", (stop: () => void) => Effect.andThen(Effect.sync(stop), Effect.never)],
  ])("leaves the room of its last step free at once when it %s", async (_, afterStep) => {
    const queues = makeQueueKeeper([{ name: "gpu", slots: 1, resource: "gpu" }]);
    const abort = new AbortController();
    const engine: typeof runWorkflow = (_, { host }) =>
      Effect.andThen(
        Effect.scoped(host.takeRoom(["gpu"], { wait: false })),
        Effect.suspend(() => {
          // Until then it is the run's, in case it has another step for it.
          expect(queues.available()).toEqual([]);
          return afterStep(() => abort.abort());
        }),
      );
    await attempt(engine, undefined, abort.signal, queues);
    expect(queues.available()).toEqual(["gpu"]);
  });

  it("ends at once when it was stopped before it began", async () => {
    expect(await attempt(() => Effect.never, undefined, AbortSignal.abort())).toMatchObject({ owed: [] });
  });
});
