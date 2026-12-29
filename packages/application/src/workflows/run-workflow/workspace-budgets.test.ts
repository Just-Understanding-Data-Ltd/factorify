/** What the budget of a workspace does to its runs: at the start, when a worker asks for work, and while one is carried out. */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { WORKSPACE_BUDGET_EXCEEDED } from "@factorify/sdk/protocol";
import { defaultFactorifyConfig } from "@factorify/config";
import { RunDiagnosisSchema } from "../../platform/schemas-diagnosis";
import { execute, failureCode } from "../../platform/testing";
import { proposeTopics, pushCsvToQueue } from "../../features/queues/use-cases";
import { spawnChildRun } from "../../features/runs/use-cases";
import { createSchedule, triggerSchedule } from "../../features/schedules/use-cases";
import { createWebhook, ingestWebhook, testWebhook } from "../../features/webhooks/use-cases";
import { signWebhookPayload } from "@domains/factories";
import { tickSchedules } from "../maintenance";
import { failed, later, ok, t, useWorkflowTest } from "./testing";

// Nothing but the budgets of workspaces limits what is spent here, and a queue is slowed by its second failure.
useWorkflowTest(() => ({ ...defaultFactorifyConfig, alerts: { ...defaultFactorifyConfig.alerts, andonConsecutiveFailures: 2 } }));

const DOLLAR = 100_000;
const DAY = 86_400_000;

const setBudget = (workspaceId: string, limits: { readonly perRunUsdCap?: number; readonly monthlyUsdCap?: number; readonly maxConcurrentRuns?: number }) =>
  execute(t.deps, "workspaces.setBudget", { workspaceId, ...limits });
const usage = (workspaceId: string) => execute(t.deps, "workspaces.usage", { workspaceId }).pipe(Effect.map(({ output }) => output));

/** Queue runs for a workspace, or for none. */
const push = (workspaceId: string | undefined, ...runIds: ReadonlyArray<string>) =>
  t.deps.queueAndon.pushBatch("default", {
    factoryId: "fac",
    armId: "auto",
    ...(workspaceId === undefined ? {} : { workspaceId }),
    items: runIds.map((runId) => ({ runId, title: runId, payloadJson: JSON.stringify({ runId }) })),
  });

/** Carry out a step of a run that costs this much. */
const spend = (attempt: ReturnType<typeof t.attemptOf>, name: string, millicents: number) =>
  attempt.startStep(name).pipe(Effect.andThen(attempt.finishStep(name, ok(), { costMillicents: millicents, providerId: "p" })));

const statusOf = (runId: string) => t.runRow(runId).status;
const findings = (runId: string) =>
  execute(t.deps, "runs.diagnose", { runId }).pipe(Effect.map(({ output }) => Schema.decodeUnknownSync(RunDiagnosisSchema)(output).findings.map(({ code, text, todo }) => ({ code, text, todo }))));

describe("starting a run for a workspace with a budget", () => {
  // @spec INV-DISPATCH-120
  it.effect("is refused with budget_exceeded once the month is spent, and goes on in the next month", () => Effect.gen(function* () {
    yield* setBudget("north", { monthlyUsdCap: 2 });
    yield* push("north", "n1");
    const run = yield* t.take("n1");
    yield* spend(run, "write", 2 * DOLLAR);

    const refused = yield* Effect.flip(push("north", "n2", "n3"));
    expect(refused).toMatchObject({
      code: "budget_exceeded",
      message: 'Workspace "north" has spent $2.00 of its monthly budget of $2.00. Nothing more is started for it until the budget is raised or the next month (UTC) begins',
      details: { workspaceId: "north", cap: "monthly", capUsd: 2, spentUsd: 2, remainingUsd: 0, periodStart: "2026-06-01T00:00:00.000Z", periodEnd: "2026-07-01T00:00:00.000Z" },
    });
    expect(t.db.raw.prepare(`SELECT COUNT(*) AS n FROM factory_runs`).get()).toEqual({ n: 1 });
    // A push that asks for nothing new is answered as ever, so that whoever repeats one learns that the run is there.
    expect(yield* push("north", "n1")).toMatchObject({ enqueued: [], skippedDuplicates: 1 });
    // One new run among those that are there is still one too many.
    expect((yield* Effect.flip(push("north", "n1", "n2"))).code).toBe("budget_exceeded");

    // Another workspace, and a run of none, know nothing of it.
    expect((yield* push("south", "s1")).enqueued).toEqual(["s1"]);
    expect((yield* push(undefined, "free")).enqueued).toEqual(["free"]);

    later(30 * DAY);
    expect((yield* push("north", "n2")).enqueued).toEqual(["n2"]);
    expect(yield* usage("north")).toMatchObject({ period: { start: "2026-07-01T00:00:00.000Z" }, spentUsd: 0, remainingUsd: 2, exhausted: false });
  }));

  // @spec INV-DISPATCH-120
  it.effect("goes on at once when the budget is raised or taken off", () => Effect.gen(function* () {
    yield* setBudget("north", { monthlyUsdCap: 0 });
    expect((yield* Effect.flip(push("north", "n1"))).code).toBe("budget_exceeded");
    yield* setBudget("north", { monthlyUsdCap: 5 });
    expect((yield* push("north", "n1")).enqueued).toEqual(["n1"]);
    yield* setBudget("north", { monthlyUsdCap: 0 });
    yield* execute(t.deps, "workspaces.removeBudget", { workspaceId: "north" });
    expect((yield* push("north", "n2")).enqueued).toEqual(["n2"]);
  }));

  // @spec INV-DISPATCH-120
  it.effect("holds for a run that another run starts: the wait for it fails with workspace_budget_exceeded", () => Effect.gen(function* () {
    yield* setBudget("north", { monthlyUsdCap: 1 });
    yield* push("north", "n1");
    const run = yield* t.take("n1");
    const part = { kind: "child", factoryId: "fac", title: "Part", input: { n: 1 } } as const;
    expect(yield* run.ask({ ...part, name: "first" })).toEqual({ state: "waiting" });
    yield* spend(run, "write", DOLLAR);
    expect(yield* run.ask({ ...part, name: "second" })).toMatchObject({ state: "ready", outcome: { ok: false, error: { signature: WORKSPACE_BUDGET_EXCEEDED } } });
    // One for a workspace that has money left is that workspace's business.
    expect(yield* run.ask({ ...part, name: "lent", workspaceId: "south" })).toEqual({ state: "waiting" });
    expect(t.db.raw.prepare(`SELECT COUNT(*) AS n FROM factory_runs WHERE parent_run_id = 'n1'`).get()).toEqual({ n: 2 });
  }));
});

describe("setting the budget of a workspace", () => {
  it.effect("is refused when no limit is named, so that a field with a wrong name takes nothing off", () => Effect.gen(function* () {
    yield* setBudget("north", { monthlyUsdCap: 5, maxConcurrentRuns: 2 });
    const refused = yield* Effect.flip(execute(t.deps, "workspaces.setBudget", { workspaceId: "north", monthlyCap: 9 }));
    expect(refused).toMatchObject({ code: "bad_request", message: "Name at least one of perRunUsdCap, monthlyUsdCap and maxConcurrentRuns. A budget without a limit is none: take it off with workspaces.removeBudget instead" });
    expect(yield* usage("north")).toMatchObject({ budget: { monthlyUsdCap: 5, maxConcurrentRuns: 2 } });
  }));

  // @spec INV-DISPATCH-120
  it.effect("changes the limits that are named and keeps the others, and holds from then on, with who did it kept", () => Effect.gen(function* () {
    const change = (limits: { readonly perRunUsdCap?: number | null; readonly monthlyUsdCap?: number | null; readonly maxConcurrentRuns?: number | null; readonly monthlyCap?: number }) =>
      execute(t.deps, "workspaces.changeBudget", { workspaceId: "north", ...limits });
    yield* setBudget("north", { monthlyUsdCap: 5, maxConcurrentRuns: 2 });
    yield* change({ monthlyUsdCap: 0, perRunUsdCap: 1 });
    expect(yield* usage("north")).toMatchObject({ budget: { perRunUsdCap: 1, monthlyUsdCap: 0, maxConcurrentRuns: 2 }, exhausted: true });
    expect(yield* failureCode(push("north", "n1"))).toBe("budget_exceeded");
    yield* change({ monthlyUsdCap: null });
    expect(yield* failureCode(push("north", "n1"))).toBe("succeeded");

    // Nothing that is named, and nothing that would be left: neither changes it.
    expect(yield* Effect.flip(change({ monthlyCap: 9 }))).toMatchObject({ code: "bad_request", message: "Name at least one of perRunUsdCap, monthlyUsdCap and maxConcurrentRuns to change" });
    expect(yield* Effect.flip(change({ perRunUsdCap: null, maxConcurrentRuns: null }))).toMatchObject({
      code: "bad_request",
      message: 'That would leave workspace "north" without a limit. Take its budget off with workspaces.removeBudget instead',
    });
    expect(yield* usage("north")).toMatchObject({ budget: { perRunUsdCap: 1, monthlyUsdCap: null, maxConcurrentRuns: 2 } });
    expect(t.db.raw.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'workspace.budget_set' AND resource_id = 'north'`).get()).toEqual({ n: 3 });
  }));
});

describe("every way of starting a run", () => {
  // @spec INV-DISPATCH-120
  it.effect("tells whoever sends a webhook that the budget is used up, and nothing of what the workspace spent", () => Effect.gen(function* () {
    yield* setBudget("north", { monthlyUsdCap: 0 });
    const { trigger, signingSecretOnce } = yield* createWebhook.run(t.deps, { name: "Hook", factoryId: "fac", workspaceId: "north" });
    const body = JSON.stringify({ title: "From outside" });
    const sent = yield* Effect.flip(ingestWebhook.run(t.deps, { triggerId: trigger.id, rawBody: body, headers: { "x-factorify-signature": signWebhookPayload(body, signingSecretOnce) } }));
    expect({ code: sent.code, message: sent.message, details: sent.details }).toEqual({
      code: "budget_exceeded",
      message: "The workspace that this webhook starts runs for has used up its budget for the month",
      details: undefined,
    });
    // The operator who tries the webhook is told all of it.
    const tried = yield* Effect.flip(testWebhook.run(t.deps, { triggerId: trigger.id, rawBody: body }));
    expect(tried).toMatchObject({ code: "budget_exceeded", details: { workspaceId: "north", capUsd: 0, spentUsd: 0 } });
    expect(tried.message).toBe('Workspace "north" has a monthly budget of $0.00, so nothing is started for it until the budget is raised');
  }));

  // @spec INV-DISPATCH-120
  it.effect("is closed to a workspace whose month is spent, and open again once its budget is raised", () => Effect.gen(function* () {
    const north = { workspaceId: "north" };
    const queue = { queueId: "default", factoryId: "fac", ...north };
    yield* push("north", "parent");
    yield* t.take("parent");
    const { schedule } = yield* createSchedule.run(t.deps, { name: "Hourly", factoryId: "fac", cronExpr: "0 * * * *", ...north });
    const { trigger, signingSecretOnce } = yield* createWebhook.run(t.deps, { name: "Hook", factoryId: "fac", ...north });
    const body = JSON.stringify({ title: "From outside" });
    const ways = {
      topics: Effect.asVoid(proposeTopics.run(t.deps, { ...queue, topics: [{ title: "Tides", payloadJson: "{}" }] })),
      csv: Effect.asVoid(pushCsvToQueue.run(t.deps, { ...queue, csv: "title\nHello\n" })),
      schedule: Effect.asVoid(triggerSchedule.run(t.deps, { scheduleId: schedule.id })),
      "webhook test": Effect.asVoid(testWebhook.run(t.deps, { triggerId: trigger.id, rawBody: body })),
      webhook: Effect.asVoid(ingestWebhook.run(t.deps, { triggerId: trigger.id, rawBody: body, headers: { "x-factorify-signature": signWebhookPayload(body, signingSecretOnce) } })),
      child: Effect.asVoid(spawnChildRun.run(t.deps, { parentRunId: "parent", parentStageId: "write", factoryId: "fac", title: "Part", payloadJson: "{}" })),
    };
    const runs = () => Number(t.db.raw.prepare(`SELECT COUNT(*) AS n FROM factory_runs`).get()?.["n"]);

    yield* setBudget("north", { monthlyUsdCap: 0 });
    for (const [way, start] of Object.entries(ways)) expect(yield* failureCode(start), way).toBe("budget_exceeded");
    expect(runs()).toBe(1);
    // A schedule that falls due leaves the slot out, says why, and goes on to the next.
    t.db.raw.prepare(`UPDATE workflow_schedules SET next_run_at = ? WHERE id = ?`).run(new Date().toISOString(), schedule.id);
    later(60_000);
    expect((yield* tickSchedules(t.deps, new Date())).map(({ outcome }) => outcome)).toEqual(["skipped"]);
    expect(t.db.raw.prepare(`SELECT last_error, skipped_runs FROM workflow_schedules WHERE id = ?`).get(schedule.id)).toEqual({
      last_error: 'Workspace "north" has a monthly budget of $0.00, so nothing is started for it until the budget is raised',
      skipped_runs: 1,
    });
    expect(runs()).toBe(1);
    // Nothing was kept of the delivery, so the sender may send it again.
    expect(t.db.raw.prepare(`SELECT total_deliveries FROM webhook_triggers WHERE id = ?`).get(trigger.id)).toEqual({ total_deliveries: 0 });

    yield* setBudget("north", { monthlyUsdCap: 10 });
    for (const [way, start] of Object.entries(ways)) expect(yield* failureCode(start), way).toBe("succeeded");
    expect(runs()).toBeGreaterThanOrEqual(6);
  }));
});

describe("claiming the runs of a workspace with a budget", () => {
  // @spec INV-DISPATCH-121
  it.effect("leaves them queued while the month is spent, takes the others, and says why", () => Effect.gen(function* () {
    yield* setBudget("north", { monthlyUsdCap: 1 });
    yield* push("north", "n1", "n2");
    yield* push("south", "s1");
    const first = yield* t.take("n1");
    yield* spend(first, "write", DOLLAR);
    yield* first.finish();

    expect((yield* t.claim())?.id).toBe("s1");
    expect(yield* t.claim()).toBeNull();
    expect(statusOf("n2")).toBe("queued");
    expect(yield* findings("n2")).toEqual([
      {
        code: "workspace_budget",
        text: 'Its workspace "north" has spent its budget for the month: $1.00 of $1.00. Nothing of it starts before the next month (UTC), in 30 days.',
        todo: "To go on now, raise the budget: pnpm factorify workspaces set-budget north --monthly-usd <dollars>",
      },
    ]);

    yield* setBudget("north", { monthlyUsdCap: 3 });
    expect((yield* t.claim())?.id).toBe("n2");
  }));

  // @spec INV-DISPATCH-121
  it.effect("says of a budget of nothing that it holds until it is raised, and not that a new month lifts it", () => Effect.gen(function* () {
    yield* push("north", "n1");
    yield* setBudget("north", { monthlyUsdCap: 0 });
    expect(yield* t.claim()).toBeNull();
    expect(yield* findings("n1")).toEqual([
      {
        code: "workspace_budget",
        text: 'Its workspace "north" has a budget of $0.00 for the month, so nothing of it starts until the budget is raised.',
        todo: "To go on now, raise the budget: pnpm factorify workspaces set-budget north --monthly-usd <dollars>",
      },
    ]);
  }));

  // @spec INV-DISPATCH-121
  it.effect("says of a month that is not spent yet what its runs under way may still spend, and how to raise one limit and keep the others", () => Effect.gen(function* () {
    yield* setBudget("north", { monthlyUsdCap: 1.5, perRunUsdCap: 1.5, maxConcurrentRuns: 3 });
    yield* push("north", "n1", "n2");
    yield* t.take("n1");
    expect(yield* t.claim()).toBeNull();
    expect(yield* findings("n2")).toEqual([
      {
        code: "workspace_budget",
        text: 'Its workspace "north" has spent $0.00 of its budget of $1.50 for the month, and its runs under way may still spend $1.50, which is all that is left. It goes on when one of them ends and has left something.',
        todo: "To go on now, raise the budget: pnpm factorify workspaces set-budget north --monthly-usd <dollars> --per-run-usd 1.5 --max-concurrent-runs 3",
      },
    ]);
    // The command is the whole budget: what it leaves out would be taken off.
    yield* setBudget("north", { monthlyUsdCap: 50, perRunUsdCap: 1.5, maxConcurrentRuns: 1 });
    expect((yield* findings("n2")).map(({ todo }) => todo)).toEqual([
      "To let more run at once, raise the limit: pnpm factorify workspaces set-budget north --monthly-usd 50 --per-run-usd 1.5 --max-concurrent-runs 2",
    ]);
  }));

  // @spec INV-DISPATCH-121
  it.effect("still counts a run that its workspace holds among those that no worker could take", () => Effect.gen(function* () {
    yield* push("north", "n1", "n2");
    const first = yield* t.take("n1");
    yield* first.startStep("render");
    expect(yield* first.elsewhere("render", ["gpu"])).toBe("queued");
    yield* t.take("n2");
    yield* setBudget("north", { maxConcurrentRuns: 1 });
    expect((yield* findings("n1")).map(({ code }) => code)).toContain("workspace_concurrency");
    // It waits for its workspace now, and for a worker that has what it needs whenever that is over.
    expect(yield* t.deps.dispatch.unservedRuns(["w1"])).toMatchObject([{ missing: ["gpu"], runIds: ["n1"] }]);
    yield* setBudget("north", { monthlyUsdCap: 0 });
    expect(yield* t.deps.dispatch.unservedRuns(["w1"])).toMatchObject([{ missing: ["gpu"], runIds: ["n1"] }]);
  }));

  // @spec INV-DISPATCH-121
  it.effect("counts what its running runs may still spend against the month, so that runs claimed together cannot pass it together", () => Effect.gen(function* () {
    yield* setBudget("north", { monthlyUsdCap: 2, perRunUsdCap: 1 });
    yield* push("north", "n1", "n2", "n3");
    const first = yield* t.take("n1");
    yield* t.take("n2");
    expect(yield* t.claim()).toBeNull();
    // What a run has spent is no longer to come, and one that ended has nothing to come.
    yield* spend(first, "write", 0.4 * DOLLAR);
    expect(yield* t.claim()).toBeNull();
    yield* first.finish();
    expect((yield* t.claim())?.id).toBe("n3");
  }));

  // @spec INV-DISPATCH-121
  it.effect("leaves them queued while as many of its runs are running as may, and takes the next when one ends or waits", () => Effect.gen(function* () {
    yield* setBudget("north", { maxConcurrentRuns: 1 });
    yield* push("north", "n1", "n2", "n3");
    yield* push(undefined, "free");
    const first = yield* t.take("n1");
    expect((yield* t.claim())?.id).toBe("free");
    expect(yield* t.claim()).toBeNull();
    expect(yield* findings("n2")).toEqual([
      {
        code: "workspace_concurrency",
        text: 'Its workspace "north" has 1 of its runs running, and may have 1 at once. It goes on when one of them ends or waits.',
        todo: "To let more run at once, raise the limit: pnpm factorify workspaces set-budget north --max-concurrent-runs 2",
      },
    ]);
    expect(yield* usage("north")).toMatchObject({ activeRuns: 3, runningRuns: 1, byFactory: [{ factoryId: "fac", spentUsd: 0, runs: 0, activeRuns: 3 }] });

    // A run that waits for a person is not running.
    yield* first.ask({ kind: "review", name: "check" });
    yield* first.waitFor("check");
    const second = yield* t.take("n2");
    expect(yield* t.claim()).toBeNull();
    yield* second.finish();
    expect((yield* t.claim())?.id).toBe("n3");
  }));
});

describe("carrying out a run of a workspace with a budget", () => {
  // @spec INV-DISPATCH-122
  it.effect("tells each step how far the run may go by the cap that leaves the least", () => Effect.gen(function* () {
    const limitWith = Effect.fnUntraced(function* (workspaceId: string, limits: Parameters<typeof setBudget>[1]) {
      yield* setBudget(workspaceId, limits);
      // Another run of the workspace has spent 40 cents of the month. This one has spent 60.
      yield* push(workspaceId, `${workspaceId}-1`, `${workspaceId}-2`);
      const other = yield* t.take(`${workspaceId}-1`);
      yield* spend(other, "write", 0.4 * DOLLAR);
      yield* other.finish();
      const attempt = yield* t.take(`${workspaceId}-2`);
      yield* spend(attempt, "write", 0.6 * DOLLAR);
      const reply = yield* attempt.startStep("next");
      return reply.next === "run" ? reply.spendLimit : reply;
    });
    expect(yield* limitWith("a", { maxConcurrentRuns: 5 })).toBeUndefined();
    expect(yield* limitWith("b", { perRunUsdCap: 3 })).toEqual({ cap: "workspace-run", millicents: 3 * DOLLAR });
    // 1.50 of 2.50 are left, on top of the 60 cents that it has cost.
    expect(yield* limitWith("c", { perRunUsdCap: 3, monthlyUsdCap: 2.5 })).toEqual({ cap: "workspace-month", millicents: 2.1 * DOLLAR });
    expect(yield* limitWith("d", { perRunUsdCap: 0.8, monthlyUsdCap: 2.5 })).toEqual({ cap: "workspace-run", millicents: 0.8 * DOLLAR });
  }));

  // @spec INV-DISPATCH-122
  it.effect("holds beside the operator's own caps, of which the least is told", () => Effect.gen(function* () {
    t.db.raw.prepare(`UPDATE queues SET spend_cap_millicents = ? WHERE id = 'default'`).run(0.5 * DOLLAR);
    yield* setBudget("north", { perRunUsdCap: 3 });
    yield* push("north", "n1");
    const attempt = yield* t.take("n1");
    expect(yield* attempt.startStep("write")).toMatchObject({ next: "run", spendLimit: { cap: "queue", millicents: 0.5 * DOLLAR } });
  }));

  // @spec INV-DISPATCH-122
  it.effect("starts no further step once the cap of a run is used up: the run fails with workspace_budget_exceeded, and goes on when the budget is raised", () => Effect.gen(function* () {
    yield* setBudget("north", { perRunUsdCap: 1 });
    yield* push("north", "n1", "n2");
    const attempt = yield* t.take("n1");
    yield* spend(attempt, "write", 1.2 * DOLLAR);

    const message = 'This run and the runs that it started have cost $1.20 of the $1.00 that a run of workspace "north" may cost. Raise the budget and resume the run to go on';
    const refused = { ok: false, error: { signature: WORKSPACE_BUDGET_EXCEEDED, message } };
    expect(yield* attempt.startStep("edit")).toEqual({ next: "finished", outcome: refused });
    // However often it asks, as a workflow that tries again in a loop does: nothing is spent.
    expect(yield* attempt.startStep("edit")).toEqual({ next: "finished", outcome: refused });
    expect(yield* t.journal("n1")).toEqual(["write:completed", "edit:failed"]);
    expect(t.spendOf("n1")).toBe(1.2 * DOLLAR);

    expect(yield* attempt.finish(failed(WORKSPACE_BUDGET_EXCEEDED, message))).toBe("failed");
    expect(t.runRow("n1")).toMatchObject({ status: "failed", last_error: message });
    expect(t.eventsOf("n1", "run_failed").at(-1)).toMatchObject({ errorSignature: WORKSPACE_BUDGET_EXCEEDED });
    // It says nothing against the queue or the arm: the next run of the workspace has a budget of its own.
    expect(t.db.raw.prepare(`SELECT consecutive_failures FROM queues WHERE id = 'default'`).get()).toEqual({ consecutive_failures: 0 });
    expect(t.arm()).toMatchObject({ trials: 0 });
    expect(t.db.raw.prepare(`SELECT COUNT(*) AS n FROM alerts`).get()).toEqual({ n: 0 });
    expect((yield* t.claim())?.id).toBe("n2");

    yield* setBudget("north", { perRunUsdCap: 5 });
    yield* t.resume("n1");
    const again = yield* t.take("n1");
    expect(yield* again.startStep("edit")).toMatchObject({ next: "run", spendLimit: { cap: "workspace-run", millicents: 5 * DOLLAR } });
  }));

  // @spec INV-DISPATCH-122
  it.effect("lets a step that is under way keep what it has, and be asked for again, after a cap is used up", () => Effect.gen(function* () {
    yield* setBudget("north", { monthlyUsdCap: 1 });
    yield* push("north", "n1", "n2");
    const [first, second] = [yield* t.take("n1"), yield* t.take("n2")];
    expect(yield* second.startStep("render")).toMatchObject({ next: "run" });
    // Another run spends the month while the step is under way.
    yield* spend(first, "write", DOLLAR);
    // What the step keeps of a job that is paid for is kept: refused, the job would be paid for again later.
    expect(yield* second.startStep("render##job")).toMatchObject({ next: "run" });
    yield* second.finishStep("render##job", ok({ jobId: "j1" }));
    // A call that the worker sent again for the step it has begun is answered as before.
    expect(yield* second.startStep("render")).toMatchObject({ next: "run" });
    yield* second.finishStep("render", ok("film"));
    // The step after it is not begun.
    expect(yield* second.startStep("edit")).toMatchObject({ next: "finished", outcome: { ok: false, error: { signature: WORKSPACE_BUDGET_EXCEEDED } } });
    expect(yield* second.finish(failed(WORKSPACE_BUDGET_EXCEEDED))).toBe("failed");

    // With a budget again, the run goes on with what the step kept and made.
    yield* setBudget("north", { monthlyUsdCap: 5 });
    yield* t.resume("n2");
    const again = yield* t.take("n2");
    expect(yield* again.startStep("render##job")).toMatchObject({ next: "finished", outcome: { ok: true, value: { jobId: "j1" } } });
    expect(yield* again.startStep("render")).toMatchObject({ next: "finished", outcome: { ok: true, value: "film" } });
    expect(yield* again.startStep("edit")).toMatchObject({ next: "run" });
  }));

  // @spec INV-DISPATCH-122
  it.effect("says at which step a run stopped whose budget let it begin none", () => Effect.gen(function* () {
    yield* setBudget("north", { perRunUsdCap: 0 });
    yield* push("north", "n1");
    const attempt = yield* t.take("n1");
    expect(yield* attempt.startStep("write")).toMatchObject({ next: "finished", outcome: { ok: false, error: { signature: WORKSPACE_BUDGET_EXCEEDED } } });
    expect(yield* attempt.finish(failed(WORKSPACE_BUDGET_EXCEEDED))).toBe("failed");
    expect(t.db.raw.prepare(`SELECT status, current_stage FROM factory_runs WHERE id = 'n1'`).get()).toEqual({ status: "failed", current_stage: "write" });
  }));

  // @spec INV-DISPATCH-122
  it.effect("counts the runs that a run started in the same workspace against the cap of a run, each once", () => Effect.gen(function* () {
    yield* setBudget("north", { perRunUsdCap: 1 });
    yield* push("north", "n1");
    const parent = yield* t.take("n1");
    yield* spend(parent, "write", 0.3 * DOLLAR);
    yield* parent.ask({ kind: "child", name: "part", factoryId: "fac", title: "Part", input: { n: 1 } });
    const childId = (yield* t.entries("n1")).find(({ name }) => name === "part")?.childRunId ?? "";
    const child = yield* t.take(childId);
    // 30 cents are gone in the tree. While the parent is carried out beside the child, each may spend half of the 70
    // that are left, on top of what it has cost itself.
    expect(yield* child.startStep("draft")).toMatchObject({ next: "run", spendLimit: { cap: "workspace-run", millicents: 0.35 * DOLLAR } });
    expect(yield* parent.startStep("check")).toMatchObject({ next: "run", spendLimit: { cap: "workspace-run", millicents: 0.65 * DOLLAR } });
    yield* child.finishStep("draft", ok());
    yield* parent.finishStep("check", ok());
    // Once the parent only waits for the child, all 70 are the child's.
    yield* parent.waitFor("part");
    expect(yield* child.startStep("write")).toMatchObject({ next: "run", spendLimit: { cap: "workspace-run", millicents: 0.7 * DOLLAR } });
    yield* child.finishStep("write", ok(), { costMillicents: 0.7 * DOLLAR, providerId: "p" });
    expect(yield* usage("north")).toMatchObject({ spentUsd: 1 });
    // It does not go on: together they have cost what one run may.
    expect(yield* child.startStep("edit")).toMatchObject({ next: "finished", outcome: { ok: false, error: { signature: WORKSPACE_BUDGET_EXCEEDED } } });
  }));

  // @spec INV-DISPATCH-122
  it.effect("lets the runs that a run started and that are carried out at once spend no more than the cap of a run together", () => Effect.gen(function* () {
    yield* setBudget("north", { perRunUsdCap: 1 });
    yield* push("north", "n1");
    const parent = yield* t.take("n1");
    yield* spend(parent, "write", 0.1 * DOLLAR);
    for (const name of ["a", "b", "c"]) yield* parent.ask({ kind: "child", name, factoryId: "fac", title: name, input: { name } });
    yield* parent.waitFor("a", "b", "c");
    const entries = yield* t.entries("n1");
    const children = [];
    for (const name of ["a", "b", "c"]) children.push(yield* t.take(entries.find((entry) => entry.name === name)?.childRunId ?? ""));
    // Each is told a third of the 90 cents that are left, and spends all of it.
    for (const child of children) {
      expect(yield* child.startStep("write")).toMatchObject({ next: "run", spendLimit: { cap: "workspace-run", millicents: 0.3 * DOLLAR } });
    }
    for (const child of children) yield* child.finishStep("write", ok(), { costMillicents: 0.3 * DOLLAR, providerId: "p" });
    expect(yield* usage("north")).toMatchObject({ spentUsd: 1 });
    for (const child of children) {
      expect(yield* child.startStep("edit")).toMatchObject({ next: "finished", outcome: { ok: false, error: { signature: WORKSPACE_BUDGET_EXCEEDED } } });
    }
  }));

  // @spec INV-DISPATCH-122
  it.effect("starts no further step of any run of the workspace once the month is spent", () => Effect.gen(function* () {
    yield* setBudget("north", { monthlyUsdCap: 1 });
    yield* push("north", "n1", "n2");
    yield* push("south", "s1");
    const [first, second, other] = [yield* t.take("n1"), yield* t.take("n2"), yield* t.take("s1")];
    // A step that is told how far it may go can still be billed for more than that.
    yield* spend(first, "write", 1.5 * DOLLAR);
    const refused = yield* second.startStep("write");
    expect(refused).toMatchObject({ next: "finished", outcome: { ok: false, error: { signature: WORKSPACE_BUDGET_EXCEEDED } } });
    expect(JSON.stringify(refused)).toContain("has spent $1.50 of its monthly budget of $1.00");
    expect(yield* other.startStep("write")).toMatchObject({ next: "run" });
    // With more to spend it goes on, by as much as is left.
    yield* setBudget("north", { monthlyUsdCap: 3 });
    expect(yield* second.startStep("edit")).toMatchObject({ next: "run", spendLimit: { cap: "workspace-month", millicents: 1.5 * DOLLAR } });
  }));

  // @spec INV-DISPATCH-122
  it.effect("leaves a run of no workspace, and one of a workspace without a budget, as they were", () => Effect.gen(function* () {
    yield* setBudget("north", { perRunUsdCap: 0, monthlyUsdCap: 0, maxConcurrentRuns: 1 });
    yield* push(undefined, "free");
    yield* push("south", "s1");
    for (const id of ["free", "s1"]) {
      const attempt = yield* t.take(id);
      yield* spend(attempt, "write", 50 * DOLLAR);
      const reply = yield* attempt.startStep("edit");
      expect(reply, id).toMatchObject({ next: "run" });
      expect(reply, id).not.toHaveProperty("spendLimit");
      expect(yield* attempt.finish(), id).toBe("passed");
    }
  }));
});
