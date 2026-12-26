import { expect, it, vi } from "@effect/vitest";
import { Effect } from "effect";
import { defaultFactorifyConfig } from "@factorify/config";
import type { StepUsage } from "@factorify/sdk/protocol";
import { addQueue } from "../../platform/testing";
import { failed, later, ok, openWorkflowTest, T0 } from "./testing";

const spend = (over: Partial<typeof defaultFactorifyConfig.spend>) =>
  ({ ...defaultFactorifyConfig, spend: { ...defaultFactorifyConfig.spend, enforced: true, perRunMaxMillicents: 100, ...over } });

// @spec INV-DISPATCH-031, INV-DISPATCH-056
it.effect("counts what the runs under way may still spend against the daily cap, so runs claimed together cannot pass it together", () => Effect.gen(function* () {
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
}));

// @spec INV-DISPATCH-031
it.effect("counts it against a queue's own cap too, and leaves other queues alone", () => Effect.gen(function* () {
  const t = yield* openWorkflowTest(spend({}));
  t.db.raw.prepare(`UPDATE queues SET spend_cap_millicents = 100 WHERE id = 'default'`).run();
  yield* addQueue(t.deps, "other", 8);
  for (const id of ["r1", "r2"]) yield* t.push(id);
  yield* t.deps.queueAndon.pushBatch("other", { factoryId: "fac", items: [{ runId: "r3", title: "r3", payloadJson: "{}" }] });
  expect((yield* t.claim())?.id).toBe("r1");
  expect((yield* t.claim())?.id).toBe("r3");
  expect(yield* t.claim()).toBeNull();
}));

// @spec INV-DISPATCH-031
it.effect("does not let a run that spent too much, another queue or another day make room or take it", () => Effect.gen(function* () {
  for (const capped of ["day", "queue"] as const) {
    const t = yield* openWorkflowTest(spend(capped === "day" ? { dailyUtcMaxMillicents: 400 } : {}));
    if (capped === "queue") t.db.raw.prepare(`UPDATE queues SET spend_cap_millicents = 400 WHERE id = 'default'`).run();
    yield* addQueue(t.deps, "other", 8);
    for (const id of ["r1", "r2", "r3"]) yield* t.push(id);
    const first = yield* t.take("r1");
    // 300 is gone and the run may spend nothing more: 100 is left, whatever it was meant to stay under.
    yield* first.startStep("write");
    yield* first.finishStep("write", ok(), { costMillicents: 300, providerId: "p" });
    expect((yield* t.claim())?.id, capped).toBe("r2");
    expect(yield* t.claim(), capped).toBeNull();
  }

  const t = yield* openWorkflowTest(spend({ dailyUtcMaxMillicents: 1000 }));
  t.db.raw.prepare(`UPDATE queues SET spend_cap_millicents = 100 WHERE id = 'default'`).run();
  yield* addQueue(t.deps, "other", 8);
  t.db.raw.exec(`INSERT INTO spend_entries (id, run_id, queue_id, factory_id, provider_id, cost_kind, millicents, created_at)
    VALUES ('old', 'r0', 'default', 'fac', 'p', 'billed', 5000, '2020-01-01T00:00:00.000Z')`);
  yield* t.deps.queueAndon.pushBatch("other", { factoryId: "fac", items: [{ runId: "r1", title: "r1", payloadJson: "{}" }] });
  yield* t.take("r1");
  yield* t.push("r2");
  expect((yield* t.claim())?.id).toBe("r2");
}));

// @spec INV-DISPATCH-031, INV-DISPATCH-056
it.effect("claims as before when nothing limits what a run may spend", () => Effect.gen(function* () {
  for (const config of [spend({ perRunMaxMillicents: null, dailyUtcMaxMillicents: 50 }), spend({ enforced: false, dailyUtcMaxMillicents: 0 })]) {
    const t = yield* openWorkflowTest(config);
    for (const id of ["r1", "r2"]) yield* t.push(id);
    expect((yield* t.claim())?.id).toBe("r1");
    expect((yield* t.claim())?.id).toBe("r2");
  }
}));

// @spec INV-DISPATCH-031
it.effect("says with each step how far the run may go, by the cap that leaves the least", () => Effect.gen(function* () {
  const NO_CAP = { perRunMaxMillicents: null, dailyUtcMaxMillicents: null };
  // Another run has spent 40 of the day, on the same queue. This one has spent 60.
  const limitWith = Effect.fnUntraced(function* (config: ReturnType<typeof spend>, queueCap: number | null = null) {
    const t = yield* openWorkflowTest(config);
    for (const id of ["r1", "r2"]) yield* t.push(id);
    const other = yield* t.take("r1");
    yield* other.startStep("write");
    yield* other.finishStep("write", ok(), { costMillicents: 40, providerId: "p" });
    yield* other.finish();
    const attempt = yield* t.take("r2");
    yield* attempt.startStep("write");
    yield* attempt.finishStep("write", ok(), { costMillicents: 60, providerId: "p" });
    t.db.raw.prepare(`UPDATE queues SET spend_cap_millicents = ? WHERE id = 'default'`).run(queueCap);
    const reply = yield* attempt.startStep("next");
    return reply.next === "run" ? reply.spendLimit : reply;
  });
  expect(yield* limitWith(spend(NO_CAP))).toBeUndefined();
  expect(yield* limitWith(spend({ ...NO_CAP, enforced: false, dailyUtcMaxMillicents: 50 }))).toBeUndefined();
  expect(yield* limitWith(spend({ perRunMaxMillicents: 300 }))).toEqual({ cap: "per-run", millicents: 300 });
  expect(yield* limitWith(spend({ perRunMaxMillicents: 300, dailyUtcMaxMillicents: 250 }))).toEqual({ cap: "daily", millicents: 210 });
  // The day is spent, so it may go no further than it has.
  expect(yield* limitWith(spend({ ...NO_CAP, dailyUtcMaxMillicents: 80 }))).toEqual({ cap: "daily", millicents: 60 });
  // A queue's own cap holds without [spend] enforced.
  expect(yield* limitWith(spend({ enforced: false }), 120)).toEqual({ cap: "queue", millicents: 80 });
  expect(yield* limitWith(spend({ ...NO_CAP, dailyUtcMaxMillicents: 110 }), 120)).toEqual({ cap: "daily", millicents: 70 });
  // The run's own cap is for good, so it is the one that is named when two leave the same.
  expect(yield* limitWith(spend({ perRunMaxMillicents: 80 }), 120)).toEqual({ cap: "per-run", millicents: 80 });
}));

const withTries = (maxAttempts: number, over: Parameters<typeof spend>[0]) =>
  ({ ...spend(over), retry: { ...defaultFactorifyConfig.retry, maxAttempts } });

// @spec INV-DISPATCH-071
it.effect.each([
  ["daily", 1, "continue"],
  ["queue", 2, "retry"],
] as const)("holds a run that was refused by the %s cap until the next day, when it goes on with what it had and as many tries, here %d", ([cap, tries, afterOne]) => Effect.gen(function* () {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  const t = yield* openWorkflowTest(withTries(tries, { perRunMaxMillicents: null, dailyUtcMaxMillicents: cap === "daily" ? 100 : null }));
  if (cap === "queue") t.db.raw.prepare(`UPDATE queues SET spend_cap_millicents = 100 WHERE id = 'default'`).run();
  yield* t.push("r1");
  const first = yield* t.take("r1");
  yield* first.startStep("write");
  yield* first.finishStep("write", ok("a draft"), { costMillicents: 60, providerId: "p" });
  yield* first.startStep("film");
  const refusal = { signature: `spend_refused:${cap}`, message: "Not today" };
  // This was not the step's failure, so it counts as none of its tries.
  expect(yield* first.finishStep("film", failed(refusal.signature, refusal.message), { retryable: true })).toEqual({ next: "retry" });
  expect(yield* first.retry("film", refusal)).toBe("queued");
  expect(t.runRow("r1")).toMatchObject({ status: "queued", current_stage: "film", last_error: "Not today", not_before: "2026-06-02T00:00:00.000Z" });
  // 40 is left of the day, which the claim would still give out.
  later(11 * 3_600_000);
  expect(yield* t.claim()).toBeNull();

  later(3_600_000);
  const second = yield* t.take("r1");
  expect((yield* second.open()).finished).toMatchObject([{ name: "write" }]);
  expect(yield* second.startStep("film")).toMatchObject({ next: "run", spendLimit: { cap, millicents: 160 } });
  expect(yield* second.finishStep("film", failed("broke"), { retryable: true })).toMatchObject({ next: afterOne });
}).pipe(Effect.ensuring(Effect.sync(() => vi.useRealTimers()))));

// @spec INV-WF-171
it.effect("holds a run whose agent is down to a reserve that is kept for as long as that takes, and looks again every half hour", () => Effect.gen(function* () {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  const t = yield* openWorkflowTest(withTries(2, NO_CAP));
  yield* t.push("r1");
  const kept = { signature: "provider_reserve_claude", message: "Only the reserve is left" };
  // Two days, which is longer than a run may wait for a provider that has no room.
  for (let look = 0; look < 96; look++) {
    const attempt = yield* t.take("r1");
    yield* attempt.startStep("draw");
    expect(yield* attempt.finishStep("draw", failed(kept.signature, kept.message), { retryable: true })).toEqual({ next: "retry" });
    expect(yield* attempt.retry("draw", kept)).toBe("queued");
    later(29 * 60_000);
    expect(yield* t.claim()).toBeNull();
    later(60_000);
  }
  // It has both of its tries still.
  for (const next of ["retry", "continue"]) {
    const attempt = yield* t.take("r1");
    yield* attempt.startStep("draw");
    expect(yield* attempt.finishStep("draw", failed("broke"), { retryable: true })).toMatchObject({ next });
    if (next === "retry") yield* attempt.retry("draw", { signature: "broke", message: "Broke" });
    later(3_600_000);
  }
}).pipe(Effect.ensuring(Effect.sync(() => vi.useRealTimers()))));

// @spec INV-DISPATCH-071
it.effect("counts the try of a step that had paid for something by then, or it would buy that again every day", () => Effect.gen(function* () {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  const t = yield* openWorkflowTest(withTries(2, { perRunMaxMillicents: null, dailyUtcMaxMillicents: 100 }));
  yield* t.push("r1");
  const refusal = { signature: "spend_refused:daily", message: "Not today" };
  const payAndBeRefused = Effect.fnUntraced(function* () {
    const attempt = yield* t.take("r1");
    yield* attempt.startStep("film");
    return { attempt, reply: yield* attempt.finishStep("film", failed(refusal.signature, refusal.message), { retryable: true, costMillicents: 60, providerId: "p" }) };
  });
  const first = yield* payAndBeRefused();
  expect(first.reply).toEqual({ next: "retry" });
  expect(yield* first.attempt.retry("film", refusal)).toBe("queued");
  expect(t.runRow("r1")).toMatchObject({ status: "queued", last_error: "Not today", not_before: "2026-06-02T00:00:00.000Z" });

  later(24 * 3_600_000);
  const second = yield* payAndBeRefused();
  expect(second.reply).toMatchObject({ next: "continue", outcome: { ok: false, error: refusal } });
}).pipe(Effect.ensuring(Effect.sync(() => vi.useRealTimers()))));

// @spec INV-DISPATCH-071
it.effect("lets it go on at once when the cap that was spent is raised the same day", () => Effect.gen(function* () {
  const t = yield* openWorkflowTest(spend({ enforced: false }));
  const setCap = (millicents: number) => t.db.raw.prepare(`UPDATE queues SET spend_cap_millicents = ? WHERE id = 'default'`).run(millicents);
  setCap(100);
  yield* t.push("r1");
  const first = yield* t.take("r1");
  yield* first.startStep("write");
  yield* first.finishStep("write", ok(), { costMillicents: 100, providerId: "p" });
  yield* first.startStep("film");
  const refusal = { signature: "spend_refused:queue", message: "Not today" };
  yield* first.finishStep("film", failed(refusal.signature), { retryable: true });
  yield* first.retry("film", refusal);
  expect(yield* t.claim()).toBeNull();
  setCap(200);
  yield* t.take("r1");
}));

const byKey = { providerId: "codex", authMode: "api_key", ok: true, durationMs: 9 } as const;
const NO_CAP = { perRunMaxMillicents: null, dailyUtcMaxMillicents: null };

// @spec INV-DUR-072
it.effect("names with each step whom a key has paid within what the caps count, and who never said how much", () => Effect.gen(function* () {
  interface Before {
    /** What the run's own first step used, and what another run used. */
    readonly own?: ReadonlyArray<StepUsage>;
    readonly others?: ReadonlyArray<StepUsage>;
    readonly onAnotherQueue?: boolean;
    readonly queueCap?: number;
  }
  const namedAfter = Effect.fnUntraced(function* (config: ReturnType<typeof spend>, { own = [], others = [], onAnotherQueue = false, queueCap }: Before) {
    const t = yield* openWorkflowTest(config);
    yield* addQueue(t.deps, "other", 8);
    t.db.raw.prepare(`UPDATE queues SET spend_cap_millicents = ? WHERE id = 'default'`).run(queueCap ?? null);
    yield* t.deps.queueAndon.pushBatch(onAnotherQueue ? "other" : "default", { factoryId: "fac", items: [{ runId: "r1", title: "r1", payloadJson: "{}" }] });
    const other = yield* t.take("r1");
    yield* other.startStep("write");
    yield* other.finishStep("write", ok(), { usage: others });
    yield* other.finish();
    yield* t.push("r2");
    const run = yield* t.take("r2");
    yield* run.startStep("write");
    yield* run.finishStep("write", ok(), { usage: own });
    const reply = yield* run.startStep("next");
    return reply.next === "run" ? reply.unpriced : reply;
  });
  const perRun = spend({ ...NO_CAP, perRunMaxMillicents: 300 });
  const daily = spend({ ...NO_CAP, dailyUtcMaxMillicents: 300 });
  expect(yield* namedAfter(spend(NO_CAP), { own: [byKey], others: [byKey] })).toBeUndefined();
  expect(yield* namedAfter(perRun, { own: [byKey] })).toEqual(["codex"]);
  expect(yield* namedAfter(perRun, { others: [byKey] })).toBeUndefined();
  expect(yield* namedAfter(daily, { others: [byKey], onAnotherQueue: true })).toEqual(["codex"]);
  expect(yield* namedAfter(spend(NO_CAP), { queueCap: 300, others: [byKey] })).toEqual(["codex"]);
  expect(yield* namedAfter(spend(NO_CAP), { queueCap: 300, others: [byKey], onAnotherQueue: true })).toBeUndefined();
  // Nobody is billed for these, or nobody can say yet that no price comes.
  for (const other of [{ authMode: "oauth" }, { authMode: "none" }, { authMode: "unknown" }, { ok: false }] as const) {
    expect(yield* namedAfter(daily, { own: [{ ...byKey, ...other }] }), JSON.stringify(other)).toBeUndefined();
  }
  // It does name prices, and left one out.
  expect(yield* namedAfter(daily, { own: [byKey], others: [{ ...byKey, listPriceMillicents: 5 }] })).toBeUndefined();
}));

// @spec INV-DUR-072
it.effect("forgets them for a cap of the day when that is over, and not for the run's own", () => Effect.gen(function* () {
  vi.useFakeTimers({ toFake: ["Date"] });
  const namedTheNextDay = Effect.fnUntraced(function* (over: Parameters<typeof spend>[0]) {
    vi.setSystemTime(T0);
    const t = yield* openWorkflowTest(spend({ ...NO_CAP, ...over }));
    yield* t.push("r1");
    const run = yield* t.take("r1");
    yield* run.startStep("write");
    yield* run.finishStep("write", ok(), { usage: [byKey] });
    expect(yield* run.startStep("next")).toMatchObject({ unpriced: ["codex"] });
    yield* run.finishStep("next", failed("busy"), { retryable: true });
    yield* run.retry("next", { signature: "busy", message: "busy" });
    later(24 * 3_600_000);
    const reply = yield* (yield* t.take("r1")).startStep("next");
    return reply.next === "run" ? reply.unpriced : reply;
  });
  expect(yield* namedTheNextDay({ dailyUtcMaxMillicents: 300 })).toBeUndefined();
  expect(yield* namedTheNextDay({ perRunMaxMillicents: 300 })).toEqual(["codex"]);
}).pipe(Effect.ensuring(Effect.sync(() => vi.useRealTimers()))));
