import { Effect } from "effect";
import { expect, it } from "vitest";
import { defaultFactorifyConfig, mergeFactorifyConfig } from "@tx-agent-kit/config";
import { ok, openWorkflowTest } from "./testing";

const spend = (over: Partial<typeof defaultFactorifyConfig.spend>) =>
  mergeFactorifyConfig({ spend: { ...defaultFactorifyConfig.spend, enforced: true, perRunMaxMillicents: 100, ...over } });

// @spec INV-DISPATCH-031
it("counts what the runs under way may still spend against the daily cap, so runs claimed together cannot pass it together", () => Effect.runPromise(Effect.gen(function* () {
  const t = yield* openWorkflowTest(spend({ dailyUtcMaxMillicents: 200 }));
  for (const id of ["r1", "r2", "r3"]) yield* t.push(id);
  const first = yield* t.take("r1");
  const second = yield* t.take("r2");
  expect(yield* t.claim()).toBeNull();

  // What a run has spent is no longer to come, and one that ended has nothing to come.
  yield* first.startStep("write");
  yield* first.finishStep("write", ok(), { costMillicents: 60, providerId: "p" });
  expect(yield* t.claim()).toBeNull();
  yield* first.finish();
  expect((yield* t.claim())?.id).toBe("r3");

  yield* second.startStep("write");
  yield* second.finishStep("write", ok(), { costMillicents: 100, providerId: "p" });
  expect(t.spendOf("r1") + t.spendOf("r2") + t.spendOf("r3")).toBeLessThanOrEqual(200);
  t.close();
})));

// @spec INV-DISPATCH-031
it("counts it against a queue's own cap too, and leaves other queues alone", () => Effect.runPromise(Effect.gen(function* () {
  const t = yield* openWorkflowTest(spend({}));
  t.db.raw.prepare(`UPDATE queues SET spend_cap_millicents = 100 WHERE id = 'default'`).run();
  yield* t.deps.execRepo.ensureQueue("other", "intake", 8);
  for (const id of ["r1", "r2"]) yield* t.push(id);
  yield* t.deps.queueAndon.pushBatch("other", { factoryId: "fac", items: [{ runId: "r3", title: "r3", payloadJson: "{}" }] });
  expect((yield* t.claim())?.id).toBe("r1");
  expect((yield* t.claim())?.id).toBe("r3");
  expect(yield* t.claim()).toBeNull();
  t.close();
})));

// @spec INV-DISPATCH-031
it("claims as before when nothing limits what a run may spend", () => Effect.runPromise(Effect.gen(function* () {
  for (const config of [spend({ perRunMaxMillicents: null, dailyUtcMaxMillicents: 50 }), spend({ enforced: false, dailyUtcMaxMillicents: 50 })]) {
    const t = yield* openWorkflowTest(config);
    for (const id of ["r1", "r2"]) yield* t.push(id);
    expect((yield* t.claim())?.id).toBe("r1");
    expect((yield* t.claim())?.id).toBe("r2");
    t.close();
  }
})));
