/** What the steps of runs used, as their workers tell it: what is kept of it, and that none of it is money. */
import { FinishStepInputSchema, type StepUsage, StopStepInputSchema } from "@factorify/sdk/protocol";
import { stepUsage } from "@domains/spend/schema";
import { Effect, Schema, Struct } from "effect";
import { describe, expect, it } from "vitest";
import { defaultFactorifyConfig, mergeFactorifyConfig } from "@factorify/config";
import { terminateRun } from "../../features/runs/run-control";
import { ok, reopen, t, T0, useWorkflowTest } from "./testing";

useWorkflowTest();

/** An answer that a subscription paid for, and that Claude priced all the same. */
const onPlan: StepUsage = {
  providerId: "claude",
  model: "a-model",
  authMode: "oauth",
  ok: true,
  listPriceMillicents: 5_000,
  tokens: { input: 10, cacheRead: 200, cacheWrite: 30, output: 40 },
  durationMs: 1_500,
};
const cutShort: StepUsage = { providerId: "codex", authMode: "oauth", ok: false, durationMs: 900 };
const kept = () => t.db.orm.select().from(stepUsage).all();
const placesOf = () => kept().map(({ id }) => id);

describe("what a step used", () => {
  // Nobody is billed for the answers of a subscription, so their price was thrown away and could never be found again.
  // @spec INV-DUR-071
  it("is kept whoever paid for it, and is no money: no run, arm or cap counts it", () => Effect.runPromise(Effect.gen(function* () {
    yield* reopen(mergeFactorifyConfig({ spend: { ...defaultFactorifyConfig.spend, enforced: true, perRunMaxMillicents: 100, dailyUtcMaxMillicents: 150 } }));
    yield* t.push("r1");
    const run = yield* t.take("r1");
    const before = yield* run.startStep("write");
    yield* run.finishStep("write", ok(), { usage: [onPlan, cutShort] });
    expect(kept()).toEqual([
      {
        id: "use_r1_a1_write_1",
        run_id: "r1",
        attempt: 1,
        step: "write",
        factory_id: "fac",
        queue_id: "default",
        provider_id: "claude",
        model: "a-model",
        auth_mode: "oauth",
        ok: true,
        list_price_millicents: 5_000,
        input_tokens: 10,
        cache_read_tokens: 200,
        cache_write_tokens: 30,
        output_tokens: 40,
        duration_ms: 1_500,
        created_at: new Date(T0).toISOString(),
      },
      expect.objectContaining({ id: "use_r1_a1_write_2", provider_id: "codex", model: null, ok: false, list_price_millicents: null, input_tokens: null, output_tokens: null }),
    ]);
    const armCost = t.db.raw.prepare(`SELECT total_cost_millicents AS cost FROM bandit_arms WHERE id = 'arm-1'`).get()?.["cost"];
    expect([t.spendOf("r1"), t.runRow("r1").cost_millicents, armCost]).toEqual([0, 0, 0]);
    expect(yield* run.startStep("next")).toEqual(before);
  })));

  // @spec INV-DUR-071
  it("is kept once, in whichever way and however late it is told, and never of an attempt that the run did not have", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const run = yield* t.take("r1");
    yield* run.startStep("write");
    yield* run.finishStep("write", ok(), { usage: [onPlan] });
    yield* run.stopStep("write", 0, { usage: [onPlan] });
    expect(placesOf()).toEqual(["use_r1_a1_write_1"]);

    yield* run.startStep("film");
    yield* terminateRun.run(t.deps, { runId: "r1" });
    expect(yield* t.code(run.stopStep("film", 0, { usage: [cutShort, onPlan] }))).toBe("conflict");
    expect(yield* t.code(run.finishStep("film", ok(), { usage: [cutShort, onPlan] }))).toBe("conflict");
    expect(yield* t.code(t.attemptOf("r1", 2).stopStep("film", 0, { usage: [onPlan] }))).toBe("conflict");
    expect(placesOf()).toEqual(["use_r1_a1_write_1", "use_r1_a1_film_1", "use_r1_a1_film_2"]);
  })));

  it("is nothing that an older worker need tell, or that an older control plane need know", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const run = yield* t.take("r1");
    yield* run.startStep("write");
    expect(yield* run.finishStep("write", ok())).toMatchObject({ next: "continue" });
    yield* run.startStep("film");
    expect(yield* run.stopStep("film", 5)).toEqual({ recorded: true });
    expect([kept(), t.spendOf("r1")]).toEqual([[], 5]);

    const stopped = { runId: "r1", attempt: 1, name: "film", costMillicents: 5 };
    const finished = { ...stopped, kind: "step", outcome: ok(), durationMs: 5 };
    const before = [Struct.omit(StopStepInputSchema.fields, ["usage"]), Struct.omit(FinishStepInputSchema.fields, ["usage"])] as const;
    expect(yield* Schema.decodeUnknownEffect(Schema.Struct(before[0]))({ ...stopped, usage: [onPlan] })).toEqual(stopped);
    expect(yield* Schema.decodeUnknownEffect(Schema.Struct(before[1]))({ ...finished, usage: [onPlan] })).toEqual(finished);
  })));
});
