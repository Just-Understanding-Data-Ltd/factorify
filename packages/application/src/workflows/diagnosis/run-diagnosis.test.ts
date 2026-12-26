/** What a run's diagnosis says in every state a run can be in, over the control plane that put it there. */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { defaultFactorifyConfig } from "@factorify/config";
import { pruneClosedRunHistory, timeOutExpiredRuns } from "@domains/factory-runs";
import { sweepControlPlane } from "../maintenance";
import { failed, later, ok, reopen, T0, t, useWorkflowTest } from "../run-workflow/testing";
import { RunDiagnosisSchema } from "../../platform/schemas-diagnosis";
import { execute, failureCode } from "../../platform/testing";

useWorkflowTest(() => ({ ...defaultFactorifyConfig, retry: { ...defaultFactorifyConfig.retry, initialIntervalSec: 30, maxAttempts: 3 } }));

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const at = (ms: number) => new Date(T0 + ms).toISOString();

const diagnose = (runId: string) =>
  execute(t.deps, "runs.diagnose", { runId }).pipe(Effect.map(({ output }) => Schema.decodeUnknownSync(RunDiagnosisSchema)(output)));
const findings = (runId: string) => diagnose(runId).pipe(Effect.map((diagnosis) => diagnosis.findings));
/** What it says of a run, without the times beside it. */
const said = (runId: string) =>
  findings(runId).pipe(Effect.map((all) => all.map(({ since: _since, until: _until, ...finding }) => finding)));

const setQueue = (columns: string) => t.db.raw.exec(`UPDATE queues SET ${columns} WHERE id = 'default'`);
const heartbeat = (workerId: string, load: object, inFlight = 0) =>
  execute(t.deps, "workers.heartbeat", { workerId, inFlight, load: { queues: [], cpuBusy: 0, ...load } });
const TOO_MANY = { signature: "provider_rate_limit", message: "Too many requests" };

it.effect("says which run it is about", () => Effect.gen(function* () {
  yield* t.begin("r1");
  expect((yield* diagnose("r1")).run).toEqual({
    id: "r1",
    title: "r1",
    factoryId: "fac",
    queueId: "default",
    status: "running",
    step: "write",
    workflow: "article@1",
    attempts: 1,
  });
  expect(yield* failureCode(diagnose("nobody"))).toBe("not_found");
}));

// @spec INV-WF-082
it.effect("says when a changed workflow left out something the run had finished", () => Effect.gen(function* () {
  yield* t.begin("r1");
  yield* t.deps.runWorkflow.startStep("w1", { runId: "r1", attempt: 1, name: "outline", kind: "step", insteadOf: "write" });
  expect(yield* findings("r1")).toEqual([
    {
      code: "replay_diverged",
      text: 'Its workflow was changed while it was under way: it started "outline" and did not ask for "write", which the run had finished.',
      todo: 'See whether "outline" did the work of "write" a second time. Raise the workflow\'s version for a change like this',
      since: at(0),
    },
    { code: "step_runs", text: '"outline" has run for a moment on w1 (host).', since: at(0) },
  ]);
}));

// @spec INV-WF-084
it.effect("says when its journal gets long", () => Effect.gen(function* () {
  yield* t.begin("r1");
  t.fill("r1", 998);
  expect(yield* findings("r1")).toEqual([expect.objectContaining({ code: "between_steps" })]);
  yield* t.attemptOf("r1", 1).step("one-more");
  expect((yield* said("r1")).at(-1)).toEqual({ code: "long_journal", text: "Its journal has 1000 entries. With 5000 it can start nothing more, and fails." });
}));

// @spec INV-WF-084
it.effect("says when its journal gets large", () => Effect.gen(function* () {
  const run = yield* t.begin("r1");
  for (let page = 1; page <= 42; page += 1) yield* run.step(`page-${page}`, "x".repeat(250_000));
  // What a person can do something about comes first.
  expect((yield* findings("r1"))[0]).toEqual({
    code: "large_journal",
    text: "Its steps have saved 10 MiB. With 50 it can start nothing more, and fails.",
    todo: "Put large output in files, and save where they are",
  });
}));

describe("a queued run", () => {
  it.effect("is next when nothing is in its way, and behind others otherwise", () => Effect.gen(function* () {
    yield* t.push("r1");
    expect(yield* said("r1")).toEqual([{ code: "next_in_line", text: "Nothing is in its way: the next worker that asks for work takes it." }]);
    later(SECOND);
    yield* t.push("r2");
    expect(yield* said("r2")).toEqual([{ code: "queued_behind", text: "1 run is ahead of it." }]);
    later(SECOND);
    yield* t.push("r3");
    expect(yield* said("r3")).toEqual([{ code: "queued_behind", text: "2 runs are ahead of it." }]);
  }));

  it.effect("waits to try again, and says why the last attempt failed", () => Effect.gen(function* () {
    const attempt = yield* t.begin("r1");
    yield* attempt.startStep("draw");
    yield* attempt.retry("draw", TOO_MANY);
    later(10 * SECOND);
    expect(yield* findings("r1")).toEqual([
      {
        code: "retry_waits",
        text: 'It tries again in 20 seconds: attempt 2 of 3 at "draw". The last one failed: Too many requests (provider_rate_limit).',
        until: at(30 * SECOND),
      },
    ]);
  }));

  // @spec INV-DISPATCH-086
  it.effect("waits because only a reserve is left that is kept, and says since when and when it looks again", () => Effect.gen(function* () {
    yield* t.push("r1");
    for (const wait of [1800, 0]) {
      const attempt = yield* t.take("r1");
      yield* attempt.startStep("draw");
      yield* attempt.retry("draw", { signature: "provider_reserve_claude", message: "Only the reserve is left" });
      later(wait * SECOND);
      yield* t.register("w1");
    }
    expect(yield* findings("r1")).toEqual([
      {
        code: "provider_at_reserve",
        text: "It waits until more than the reserve of claude is left, because stop_at_reserve in config.toml keeps that. The run looks again in 30 minutes. That uses up none of its tries.",
        since: at(0),
        until: at(3600 * SECOND),
      },
    ]);
  }));

  it.effect("waits for a provider to have room, and says since when and when it asks again", () => Effect.gen(function* () {
    yield* t.push("r1");
    for (const wait of [30, 60, 120, 240]) {
      const attempt = yield* t.take("r1");
      yield* attempt.startStep("draw");
      yield* attempt.retry("draw", { signature: "provider_rate_limit_claude", message: "The usage limit is reached" });
      if (wait < 240) later(wait * SECOND);
      yield* t.register("w1");
    }
    later(60 * SECOND);
    expect(yield* findings("r1")).toEqual([
      {
        code: "provider_full",
        text: "It waits for claude to have room again. It has had none for 5 minutes. The run asks again in 3 minutes. For a day, that uses up none of its tries. The last answer: The usage limit is reached (provider_rate_limit_claude).",
        since: at(0),
        until: at((30 + 60 + 120 + 240) * SECOND),
      },
    ]);
  }));

  // @spec INV-DISPATCH-086
  it.effect("has used up a try when what found no room had cost something", () => Effect.gen(function* () {
    yield* t.push("r1");
    const error = { signature: "provider_rate_limit_claude", message: "The usage limit is reached" };
    const attempt = yield* t.take("r1");
    yield* attempt.startStep("draw");
    yield* attempt.finishStep("draw", { ok: false, error }, { retryable: true, costMillicents: 40 });
    yield* attempt.retry("draw", error);
    expect((yield* findings("r1")).map(({ code, text }) => [code, text])).toEqual([
      ["retry_waits", 'It tries again in 30 seconds: attempt 2 of 3 at "draw". The last one failed: The usage limit is reached (provider_rate_limit_claude).'],
    ]);
  }));

  it.effect("waits to try again after its worker went away", () => Effect.gen(function* () {
    yield* t.push("r1");
    yield* (yield* t.take("r1")).startStep("write");
    later(2 * MINUTE);
    yield* sweepControlPlane(t.deps, new Date());
    yield* t.register("w2");
    expect(yield* said("r1")).toEqual([
      { code: "retry_waits", text: 'It tries again in 30 seconds: attempt 2 of 3 at "write". The last one ended when its worker, w1, went away.' },
    ]);
  }));

  it.effect("was handed back by a worker that stopped, which costs it nothing", () => Effect.gen(function* () {
    yield* t.push("r1");
    yield* (yield* t.take("r1")).startStep("write");
    yield* execute(t.deps, "workers.deregister", { workerId: "w1" });
    yield* t.register("w2");
    const handedBack = { code: "handed_back", text: "Its worker, w1, stopped and gave it back at \"write\". That does not count as a try." };
    expect(yield* said("r1")).toEqual([handedBack, { code: "next_in_line", text: "Nothing is in its way: the next worker that asks for work takes it." }]);
    setQueue("status = 'paused'");
    expect((yield* said("r1")).map(({ code }) => code)).toEqual(["queue_paused", "handed_back"]);
  }));

  it.effect("says what its queue does", () => Effect.gen(function* () {
    yield* t.push("r1");
    const todo = "Resume it: pnpm factorify cp queues.resume --queueId default";
    setQueue("status = 'paused'");
    expect(yield* said("r1")).toEqual([{ code: "queue_paused", text: 'Its queue "default" is paused.', todo }]);
    setQueue("status = 'draining'");
    expect(yield* said("r1")).toEqual([{ code: "queue_draining", text: 'Its queue "default" is draining: it starts nothing new.', todo }]);
    setQueue("status = 'active', max_concurrency = 1");
    yield* t.take("r1");
    yield* t.push("r2");
    expect(yield* said("r2")).toEqual([{ code: "queue_full", text: 'Its queue "default" is full: it runs 1 of at most 1.' }]);
    t.db.raw.exec("UPDATE factory_runs SET queue_id = 'gone' WHERE id = 'r2'");
    expect(yield* said("r2")).toEqual([
      { code: "queue_missing", text: 'Its queue "gone" does not exist.', todo: "Create it: pnpm factorify cp queues.create --id gone --maxConcurrency 4" },
    ]);
  }));

  it.effect("says that repeated failures slowed its queue", () => Effect.gen(function* () {
    yield* t.push("r1");
    yield* t.take("r1");
    yield* t.push("r2");
    setQueue("consecutive_failures = 3, last_failure_sig = 'provider_auth'");
    expect(yield* said("r2")).toEqual([
      {
        code: "queue_slowed",
        text: 'Its queue "default" takes one run at a time, and one runs now: 3 runs in a row failed the same way (provider_auth). It speeds up again when a run passes or waits for a person.',
        todo: "See why they failed: pnpm factorify cp runs.list --status failed --limit 5",
      },
    ]);
  }));

  it.effect("says that its queue lowered its own limit", () => Effect.gen(function* () {
    yield* reopen({ ...defaultFactorifyConfig, adaptiveQueues: { ...defaultFactorifyConfig.adaptiveQueues, enabled: true } });
    setQueue("cwnd = 1, last_signal = 'rate_limit'");
    yield* t.push("r1");
    yield* t.take("r1");
    yield* t.push("r2");
    expect(yield* said("r2")).toEqual([
      { code: "queue_full", text: 'Its queue "default" is full: it runs 1 of at most 1. That limit adapts, up to 8, and was last lowered by a rate limit.' },
    ]);
  }));

  it.effect("says when a spend cap is reached, and until when", () => Effect.gen(function* () {
    yield* reopen({ ...defaultFactorifyConfig, spend: { enforced: true, perRunMaxMillicents: null, dailyUtcMaxMillicents: 500_000, allowedBilledProviders: [] } });
    const first = yield* t.begin("r1");
    yield* first.startStep("draw");
    yield* first.finishStep("draw", ok(), { costMillicents: 600_000 });
    yield* first.finish();
    yield* t.push("r2");
    const daily = {
      code: "daily_cap",
      text: "Today's spend cap is reached: $6.00 of $5.00, with what the runs under way may still spend. Nothing starts before midnight UTC, in 12 hours.",
      todo: "To go on today, raise daily_utc_max_millicents under [spend] in config.toml, and restart the control plane.",
      until: "2026-06-02T00:00:00.000Z",
    };
    expect(yield* findings("r2")).toEqual([daily]);
    setQueue("spend_cap_millicents = 550000");
    expect(yield* findings("r2")).toEqual([
      daily,
      {
        code: "queue_spent",
        text: 'Its queue "default" has spent its cap for today: $6.00 of $5.50, with what its runs may still spend. It starts nothing before midnight UTC, in 12 hours.',
        todo: "To go on today, raise it, for example to $11.00: pnpm factorify cp queues.create --id default --spendCapMillicents 1100000",
        until: "2026-06-02T00:00:00.000Z",
      },
    ]);
  }));

  it.effect("says that no worker is online, and when the others were last heard from", () => Effect.gen(function* () {
    yield* t.push("r1");
    later(3 * HOUR);
    yield* sweepControlPlane(t.deps, new Date());
    const todo = "Start one: pnpm factorify worker start";
    expect(yield* said("r1")).toEqual([{ code: "no_worker", text: "No worker is online. w1 (host) was last heard from 3 hours ago.", todo }]);
    t.db.raw.exec("DELETE FROM workers");
    expect(yield* said("r1")).toEqual([{ code: "no_worker", text: "No worker is online.", todo }]);
  }));

  it.effect("says why the workers that have its workflow cannot carry it out", () => Effect.gen(function* () {
    yield* t.push("r1");
    yield* t.register("w1", { workflows: ["news@1"] });
    yield* t.register("w2", { workflows: ["news@1"] });
    yield* heartbeat("w1", { unready: { "article@1": "The layer of article@1 could not be built: No such file: model.bin", "film@1": "Its layer is still being built" } });
    expect((yield* said("r1")).map(({ code, text }) => [code, text])).toEqual([
      ["layer_failed", "w1 (host) has article@1, but cannot carry it out now. The layer of article@1 could not be built: No such file: model.bin."],
    ]);
    yield* heartbeat("w1", {});
    expect((yield* said("r1")).map(({ code }) => code)).toEqual(["no_workflow"]);
  }));

  it.effect("says which workflows the online workers have when none has its own", () => Effect.gen(function* () {
    yield* t.push("r1");
    yield* t.register("w1", { workflows: ["article@2", "news@1"] });
    yield* t.register("w2", { workflows: [] });
    expect(yield* said("r1")).toEqual([
      {
        code: "no_workflow",
        text: "No online worker has article@1. w1 (host) has article@2 and news@1; w2 (host) has none.",
        todo: "Start a worker that has it. If a new version took its place, name the old one in previousWorkflows of its factory until those runs are over, and start the workers again.",
      },
    ]);
  }));

  it.effect("says what its next step needs that no worker has", () => Effect.gen(function* () {
    yield* t.register("w1", { capabilities: ["render"] });
    yield* t.register("w2", { workflows: ["news@1"], capabilities: ["gpu"] });
    const attempt = yield* t.begin("r1");
    yield* attempt.elsewhere("film", ["render", "gpu"]);
    expect(yield* said("r1")).toEqual([
      {
        code: "lacks_capability",
        text: 'Its next step, "film", needs render and gpu. No online worker that has article@1 has both: w1 (host) lacks gpu.',
        todo: "Start a worker that has article@1 and offers render and gpu.",
      },
    ]);
  }));

  it.effect("says how a worker comes to offer an agent", () => Effect.gen(function* () {
    yield* t.register("w1", { capabilities: [] });
    const attempt = yield* t.begin("r1");
    yield* attempt.elsewhere("draft", ["agent:claude"]);
    expect((yield* said("r1"))[0]?.todo).toBe(
      "Start a worker that has article@1 and offers agent:claude. It offers an agent whose program is on its PATH and whose provider is on.",
    );
  }));

  it.effect("says that an agent is no provider that was set up, and which there are", () => Effect.gen(function* () {
    yield* t.deps.providerCredentials.ensureDefaults();
    const attempt = yield* t.begin("r1");
    yield* attempt.elsewhere("draft", ["agent:claud"]);
    expect(yield* said("r1")).toEqual([
      {
        code: "no_provider",
        text: 'Its next step, "draft", asks "claud", and no provider has that id. There are: agy, claude, codex, cursor, kiro, openai-compat, opencode, pi and t3.',
        todo: "Correct the instanceId in the workflow or its arm, or add a provider with that id on the workbench's Providers page.",
      },
    ]);
  }));

  it.effect("says when the workers that could take it are full, draining or have no room for what it needs", () => Effect.gen(function* () {
    yield* t.register("w1", { capabilities: ["gpu"] });
    const attempt = yield* t.begin("r1");
    yield* attempt.elsewhere("film", ["gpu"]);
    yield* heartbeat("w1", { queues: [{ name: "gpu", resource: "gpu", limit: 1, slots: 1, running: 1, waiting: 2 }] });
    expect(yield* said("r1")).toEqual([{ code: "no_room", text: 'w1 (host) has no room for its next step, "film": gpu runs 1 of at most 1 there.' }]);
    yield* execute(t.deps, "workers.drain", { workerId: "w1", caller: "operator" });
    expect(yield* said("r1")).toEqual([
      { code: "worker_draining", text: "w1 (host) is draining: it takes nothing new until it is started again.", todo: "Start it again on its machine: pnpm factorify worker start" },
    ]);
    yield* t.register("w1", { capabilities: ["gpu"] });
    t.db.raw.exec("UPDATE workers SET max_concurrency = 1");
    yield* t.push("r2");
    t.db.raw.exec("UPDATE factory_runs SET status = 'running', leased_by_worker = 'w1' WHERE id = 'r2'");
    expect(yield* said("r1")).toEqual([{ code: "worker_full", text: "w1 (host) holds as many runs as it takes: 1 of 1." }]);
  }));

  it.effect("has no trouble with a worker that is busy while another one is free", () => Effect.gen(function* () {
    yield* t.push("r1");
    yield* t.register("w2");
    yield* execute(t.deps, "workers.drain", { workerId: "w1", caller: "operator" });
    expect(yield* said("r1")).toEqual([{ code: "next_in_line", text: "Nothing is in its way: the next worker that asks for work takes it." }]);
  }));

  it.effect("gives every reason there is, first the ones to act on", () => Effect.gen(function* () {
    const attempt = yield* t.begin("r1");
    yield* attempt.startStep("draw");
    yield* attempt.retry("draw", TOO_MANY);
    setQueue("status = 'paused'");
    t.db.raw.exec("DELETE FROM workers");
    expect((yield* said("r1")).map(({ code }) => code)).toEqual(["queue_paused", "no_worker", "retry_waits"]);
  }));

  it.effect("of stages can be carried out by nobody", () => Effect.gen(function* () {
    yield* t.push("r1");
    t.db.raw.exec("UPDATE factory_runs SET manifest_json = '{}'");
    expect(yield* said("r1")).toEqual([
      {
        code: "made_of_stages",
        text: "It was made of stages, from before workflows. Nothing can carry it out any more.",
        todo: "Queue its input again, and cancel this one: pnpm factorify cancel r1",
      },
    ]);
    expect((yield* diagnose("r1")).run.workflow).toBeNull();
  }));
});

describe("a running run", () => {
  it.effect("says which step runs where, since when, and how long that usually takes", () => Effect.gen(function* () {
    for (const [index, seconds] of [50, 60, 70, 60, 60].entries()) {
      const runId = `earlier-${index}`;
      yield* t.push(runId);
      const attempt = yield* t.take(runId);
      yield* attempt.startStep("write");
      yield* attempt.finishStep("write", ok(), { durationMs: seconds * SECOND });
      yield* attempt.finish();
    }
    yield* t.push("r1");
    const attempt = yield* t.take("r1");
    yield* attempt.startStep("write");
    yield* attempt.startStep("look-around");
    later(40 * SECOND);
    yield* heartbeat("w1", {}, 1);
    expect(yield* findings("r1")).toEqual([
      { code: "step_runs", text: '"write" has run for 40 seconds on w1 (host). It usually takes 1 minute.', since: at(0) },
      { code: "step_runs", text: '"look-around" has run for 40 seconds on w1 (host).', since: at(0) },
    ]);
  }));

  it.effect("says when no step of it runs, and when that is for a lack of room", () => Effect.gen(function* () {
    yield* t.begin("r1");
    later(10 * SECOND);
    yield* heartbeat("w1", {}, 1);
    const held = "w1 (host) has held it for 10 seconds, and no step of it runs now.";
    expect(yield* findings("r1")).toEqual([{ code: "between_steps", text: held, since: at(0) }]);
    const gpu = { name: "gpu", resource: "gpu", limit: 1, slots: 2, running: 1, waiting: 1 };
    const agent = { name: "agent", resource: "provider", limit: 4, slots: 4, running: 1, waiting: 0 };
    yield* heartbeat("w1", { queues: [gpu, agent] }, 1);
    expect(yield* said("r1")).toEqual([{ code: "waits_for_room", text: `${held} A step waits for room there: gpu runs 1 of at most 1.` }]);
  }));

  it.effect("says that its worker went away, and what then becomes of it", () => Effect.gen(function* () {
    const attempt = yield* t.begin("r1");
    yield* attempt.startStep("draw");
    later(MINUTE);
    const todo = "Look at that worker, and start it again if it stopped: pnpm factorify worker start";
    expect(yield* findings("r1")).toEqual([
      {
        code: "worker_gone",
        text: 'w1 (host) holds it, at "draw", and was last heard from 1 minute ago. If that worker stays away, the run goes back on its queue in 30 seconds.',
        todo,
        since: at(0),
        until: at(90 * SECOND),
      },
    ]);
    t.db.raw.exec("DELETE FROM workers");
    later(MINUTE);
    expect(yield* said("r1")).toEqual([
      { code: "worker_gone", text: 'w1 holds it, at "draw", and is not registered any more. The run goes back on its queue in a moment.', todo },
    ]);
  }));

  // How often the control plane looks was taken for how often a worker reports.
  it.effect("does not say so of a worker that reports in time, however often the control plane looks", () => Effect.gen(function* () {
    yield* reopen({ ...defaultFactorifyConfig, workers: { ...defaultFactorifyConfig.workers, heartbeatIntervalSec: 5 } });
    yield* t.push("r1");
    yield* (yield* t.take("r1")).startStep("draw");
    later(30 * SECOND);
    expect(yield* said("r1")).toEqual([{ code: "step_runs", text: '"draw" has run for 30 seconds on w1 (host).' }]);
  }));

  it.effect("says that its last attempt is lost with its worker", () => Effect.gen(function* () {
    yield* reopen({ ...defaultFactorifyConfig, retry: { ...defaultFactorifyConfig.retry, maxAttempts: 1 } });
    yield* t.push("r1");
    yield* (yield* t.take("r1")).startStep("draw");
    later(MINUTE);
    expect((yield* said("r1"))[0]?.text).toContain("If that worker stays away, the run fails in 30 seconds: this was its last attempt.");
    yield* execute(t.deps, "runs.cancel", { runId: "r1" });
    expect((yield* said("r1"))[0]?.text).toContain("If that worker stays away, the run ends cancelled in 30 seconds.");
  }));

  it.effect("says that a cancel waits for its step", () => Effect.gen(function* () {
    const attempt = yield* t.begin("r1");
    yield* attempt.startStep("draw");
    yield* execute(t.deps, "runs.cancel", { runId: "r1", reason: "wrong topic" });
    later(5 * SECOND);
    yield* heartbeat("w1", {}, 1);
    expect(yield* said("r1")).toEqual([
      { code: "cancel_waits", text: "operator asked to cancel it 5 seconds ago: wrong topic. It ends once its step has stopped." },
      { code: "step_runs", text: '"draw" has run for 5 seconds on w1 (host).' },
    ]);
  }));
});

describe("a run that waits", () => {
  it.effect("for a review says its score, and how to decide", () => Effect.gen(function* () {
    const attempt = yield* t.begin("r1");
    yield* attempt.step("draw");
    yield* attempt.judge("judge", 72);
    yield* attempt.ask({ kind: "review", name: "approve" });
    yield* attempt.waitFor("approve");
    later(2 * HOUR);
    expect(yield* findings("r1")).toEqual([
      {
        code: "waits_for_review",
        text: 'It has waited 2 hours for a person to decide "approve". It scored 72, and the pass mark is 80.',
        todo: 'Decide it: pnpm factorify approve r1, pnpm factorify reject r1, or pnpm factorify send-back r1 --note "what to change". That goes back to "draw", or with --to to write.',
        since: at(0),
      },
    ]);
  }));

  it.effect("for a review says that something blocks it, whatever its score", () => Effect.gen(function* () {
    const attempt = yield* t.begin("r1");
    yield* attempt.judge("judge", 90, 1);
    yield* attempt.ask({ kind: "review", name: "approve" });
    yield* attempt.waitFor("approve");
    expect((yield* findings("r1"))[0]?.text).toContain("It scored 90, and the pass mark is 80. It fails 1 hard blocker.");
  }));

  it.effect("for several reviews at once names each one in its commands", () => Effect.gen(function* () {
    yield* t.push("r1");
    const attempt = yield* t.take("r1");
    yield* attempt.ask({ kind: "review", name: "facts" });
    yield* attempt.ask({ kind: "review", name: "tone" });
    yield* attempt.waitFor("facts", "tone");
    expect((yield* said("r1")).map(({ todo }) => todo)).toEqual([
      "Decide it: pnpm factorify approve r1 --review facts, or pnpm factorify reject r1 --review facts",
      "Decide it: pnpm factorify approve r1 --review tone, or pnpm factorify reject r1 --review tone",
    ]);
  }));

  it.effect("for a signal says how to send it", () => Effect.gen(function* () {
    const attempt = yield* t.begin("r1");
    yield* attempt.ask({ kind: "signal", name: "go" });
    yield* attempt.waitFor("go");
    later(MINUTE);
    expect(yield* findings("r1")).toEqual([
      {
        code: "waits_for_signal",
        text: 'It has waited 1 minute for the signal "go".',
        todo: "Send it, with --payloadJson when the workflow expects a value: pnpm factorify cp signals.send --runId r1 --signalName go",
        since: at(0),
      },
    ]);
  }));

  it.effect("for a timer says when it goes on, and names every other thing that would wake it", () => Effect.gen(function* () {
    const attempt = yield* t.begin("r1");
    yield* attempt.ask({ kind: "timer", name: "a-day", durationMs: 24 * HOUR });
    yield* attempt.ask({ kind: "signal", name: "go" });
    yield* attempt.waitFor("go", "a-day");
    later(2 * HOUR);
    expect((yield* findings("r1")).map(({ code, text, until }) => ({ code, text, until }))).toEqual([
      { code: "waits_for_signal", text: 'It has waited 2 hours for the signal "go".', until: undefined },
      { code: "waits_for_timer", text: 'It sleeps until its timer "a-day" is due, in 22 hours.', until: at(24 * HOUR) },
    ]);
  }));

  // @spec INV-DISPATCH-052
  it.effect("says when no online worker has its workflow, for nobody carries it on after that", () => Effect.gen(function* () {
    const attempt = yield* t.begin("r1");
    yield* attempt.ask({ kind: "signal", name: "go" });
    yield* attempt.waitFor("go");
    expect((yield* findings("r1")).map(({ code }) => code)).toEqual(["waits_for_signal"]);
    yield* t.register("w1", { workflows: ["article@2"] });
    expect((yield* findings("r1")).map(({ code, text }) => [code, text])).toEqual([
      ["waits_for_signal", 'It has waited a moment for the signal "go".'],
      ["no_workflow", "No online worker has article@1, which it needs to go on after that."],
    ]);
    yield* heartbeat("w1", { unready: { "article@1": "Its layer is still being built" } });
    expect((yield* findings("r1")).map(({ code }) => code)).toEqual(["waits_for_signal", "layer_failed"]);
  }));

  it.effect("for a child run says how that one is, and where to look", () => Effect.gen(function* () {
    const attempt = yield* t.begin("r1");
    yield* attempt.ask({ kind: "child", name: "pictures", factoryId: "auto", title: "The pictures", input: {} });
    yield* attempt.waitFor("pictures");
    later(MINUTE);
    const child = String(t.db.raw.prepare("SELECT id FROM factory_runs WHERE parent_run_id = 'r1'").get()?.["id"]);
    expect(yield* findings("r1")).toEqual([
      {
        code: "waits_for_child",
        text: `It has waited 1 minute for its child run ${child} ("The pictures"), which is queued.`,
        todo: `See what keeps that one: pnpm factorify diagnose ${child}`,
        since: at(0),
      },
    ]);
    for (const [status, says] of [["running", "is running"], ["waiting-human-review", "waits for a person"], ["timed_out", "timed out"]] as const) {
      t.db.raw.prepare("UPDATE factory_runs SET status = ? WHERE id = ?").run(status, child);
      expect((yield* findings("r1"))[0]?.text).toMatch(new RegExp(`, which ${says}\\.$`));
    }
  }));
});

describe("a run that ended", () => {
  const resume = "pnpm factorify cp runs.resume --runId r1";

  it.effect("failed at a step, and can go on from there", () => Effect.gen(function* () {
    const attempt = yield* t.begin("r1");
    yield* attempt.startStep("draw");
    yield* attempt.finishStep("draw", failed("bad_input", "The brief is empty"));
    yield* attempt.finish(failed("bad_input", "The brief is empty"));
    later(HOUR);
    expect(yield* findings("r1")).toEqual([
      {
        code: "failed",
        text: 'It failed at "draw" 1 hour ago: The brief is empty (bad_input).',
        todo: `Put that right, then carry on from there: ${resume}`,
        since: at(0),
      },
    ]);
  }));

  it.effect("names the step that failed, not the one that then undid something", () => Effect.gen(function* () {
    const attempt = yield* t.begin("r1");
    yield* attempt.startStep("ship");
    yield* attempt.finishStep("ship", failed("no_van", "There is no van"));
    yield* attempt.step("give-back");
    yield* attempt.finish(failed("no_van", "There is no van"));
    expect((yield* said("r1"))[0]?.text).toBe('It failed at "ship" a moment ago: There is no van (no_van).');
  }));

  it.effect("failed after every attempt it had", () => Effect.gen(function* () {
    let attempt = yield* t.begin("r1");
    for (const wait of [30, 60]) {
      yield* attempt.startStep("draw");
      yield* attempt.retry("draw", TOO_MANY);
      later(wait * SECOND);
      attempt = yield* t.take("r1");
    }
    yield* attempt.startStep("draw");
    yield* attempt.finishStep("draw", failed(TOO_MANY.signature, TOO_MANY.message), { retryable: true });
    yield* attempt.finish(failed(TOO_MANY.signature, TOO_MANY.message));
    expect((yield* said("r1"))[0]?.text).toBe('It failed at "draw" a moment ago, after 3 attempts: Too many requests (provider_rate_limit).');
  }));

  const loseThreeTimes = Effect.fnUntraced(function* (step?: string) {
    yield* t.push("r1");
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      yield* t.register("w1");
      const held = yield* t.take("r1");
      if (step !== undefined) yield* held.startStep(step);
      later(2 * MINUTE);
      yield* sweepControlPlane(t.deps, new Date());
      later(2 * MINUTE);
    }
  });
  const workerLost = (place: string, minutes: number) => ({
    code: "worker_lost",
    text: `Its worker, w1, went away${place} ${minutes} minutes ago, and it had no attempt left after 3.`,
    todo: `See in that worker's log what stopped it, then carry on from there: ${resume}`,
  });

  it.effect("failed because its worker went away once too often", () => Effect.gen(function* () {
    yield* loseThreeTimes();
    expect(yield* said("r1")).toEqual([workerLost("", 2)]);
  }));

  // @spec INV-DISPATCH-051
  it.effect("failed because its worker went away once too often during a step, which its workflow was told", () => Effect.gen(function* () {
    yield* loseThreeTimes("draw");
    yield* t.register("w2");
    const told = yield* t.take("r1", "w2");
    const lost = (yield* told.open()).finished.at(-1)?.outcome;
    yield* told.finish(lost);
    later(MINUTE);
    expect(yield* said("r1")).toEqual([workerLost(' at "draw"', 3)]);
  }));

  // @spec INV-DUR-059
  it.effect("failed with a child run, which is where to look", () => Effect.gen(function* () {
    const parent = yield* t.begin("r1");
    yield* parent.ask({ kind: "child", name: "pictures", factoryId: "auto", title: "The pictures", input: {} });
    yield* parent.waitFor("pictures");
    const job = yield* t.claim();
    const child = t.attemptOf(job?.id ?? "", 1);
    yield* child.startStep("draw");
    yield* child.finishStep("draw", failed("bad_input", "No brief"));
    yield* child.finish(failed("bad_input", "No brief"));
    const again = yield* t.take("r1");
    yield* again.finish(failed("bad_input", "No brief"));
    expect(yield* said("r1")).toEqual([
      {
        code: "failed",
        text: `It failed a moment ago, with its child run ${job?.id}: No brief (bad_input).`,
        todo: `See what that one ran into, and put it right: pnpm factorify diagnose ${job?.id}. Then have both go on where they were: ${resume}`,
      },
    ]);
    yield* t.resume(job?.id ?? "");
    yield* (yield* t.take(job?.id ?? "")).finish();
    expect(yield* said("r1")).toMatchObject([{ todo: `That one has passed since. Go on with what it made: ${resume}` }]);
  }));

  // @spec INV-DUR-053
  it.effect("failed because a signal could not be read, and waits for it again when it is resumed", () => Effect.gen(function* () {
    const attempt = yield* t.begin("r1");
    yield* attempt.ask({ kind: "signal", name: "reply" });
    yield* t.send("r1", "reply", 42);
    yield* attempt.finish({ ok: false, error: { signature: "value_unreadable", message: '"reply" holds a value that does not fit its schema', step: "reply" } });
    expect(yield* said("r1")).toEqual([
      {
        code: "failed",
        text: 'It failed a moment ago, because of the signal "reply": "reply" holds a value that does not fit its schema (value_unreadable).',
        todo: "Have it wait for that signal again: pnpm factorify cp runs.resume --runId r1. Then send one that fits: pnpm factorify cp signals.send --runId r1 --signalName reply --payloadJson <value>",
      },
    ]);
  }));

  // @spec INV-WF-066
  it.effect("failed because another run has what it published, all of which going on would make once more", () => Effect.gen(function* () {
    for (const runId of ["r0", "r1"]) {
      const attempt = yield* t.begin(runId);
      yield* attempt.startStep("post");
      const reply = yield* attempt.finishStep("post", ok("live"), { refs: [{ system: "cms", kind: "article", externalId: "art-1", publishedAt: at(0) }] });
      yield* attempt.finish(reply.next === "continue" ? reply.outcome : undefined);
    }
    expect(yield* said("r1")).toEqual([
      {
        code: "failed",
        text: 'It failed at "post" a moment ago: External ref cms/article/art-1 already belongs to run "r0" (external_ref_conflict).',
        todo: `What "post" made is still there, and doing it again makes all of it once more. So take that away first, and see to it that no two runs make the same. Then carry on from there: ${resume}`,
      },
    ]);
  }));

  it.effect("scored too low, and can have its work done again", () => Effect.gen(function* () {
    const attempt = yield* t.begin("r1");
    yield* attempt.judge("judge", 60);
    yield* attempt.finish();
    expect(yield* said("r1")).toEqual([
      {
        code: "failed",
        text: 'It failed at "judge" a moment ago: "judge" scored 60 with 0 blockers; the pass mark is 80 with none (below_pass_mark).',
        todo: `Have its work done again from a step: ${resume} --fromStage write`,
      },
    ]);
  }));

  it.effect("ran out of time", () => Effect.gen(function* () {
    yield* t.begin("r1");
    t.db.raw.exec("UPDATE factory_runs SET execution_timeout_sec = 3600");
    later(2 * HOUR);
    yield* timeOutExpiredRuns(t.db.orm, { now: new Date(), batchSize: 10 });
    expect(yield* said("r1")).toEqual([
      { code: "timed_out", text: "It ran out of time a moment ago: all of it may take 1 hour.", todo: `To give it that long again: ${resume}` },
    ]);
  }));

  // @spec INV-DUR-050
  it.effect("failed or ran out of time so long ago that its history was deleted, and has nothing to carry on from", () => Effect.gen(function* () {
    yield* (yield* t.begin("failed")).finish(failed("no_network", "No network"));
    yield* t.begin("late");
    t.db.raw.exec("UPDATE factory_runs SET execution_timeout_sec = 3600 WHERE id = 'late'");
    later(2 * HOUR);
    yield* timeOutExpiredRuns(t.db.orm, { now: new Date(), batchSize: 10 });
    later(91 * 24 * HOUR);
    yield* pruneClosedRunHistory(t.db.orm, { now: new Date(), retainDays: 90, batchSize: 50 });
    const todo = "Its history was deleted, so it cannot go on from where it was. Queue its input again as a new run.";
    expect((yield* said("failed")).map((finding) => [finding.code, finding.todo])).toEqual([["failed", todo]]);
    expect((yield* said("late")).map((finding) => [finding.code, finding.todo])).toEqual([["timed_out", todo]]);
  }));

  it.effect("was turned down, cancelled or terminated by somebody", () => Effect.gen(function* () {
    const attempt = yield* t.begin("r1");
    yield* attempt.ask({ kind: "review", name: "approve" });
    yield* attempt.waitFor("approve");
    yield* t.decide("r1", "approve", "rejected", { note: "Too long" });
    later(HOUR);
    expect(yield* said("r1")).toEqual([{ code: "rejected", text: 'alice rejected it at "approve" 1 hour ago: Too long.' }]);
    yield* t.push("r2");
    yield* execute(t.deps, "runs.cancel", { runId: "r2", reason: "wrong topic", actor: "bob" });
    expect(yield* said("r2")).toEqual([{ code: "cancelled", text: "bob cancelled it a moment ago: wrong topic." }]);
    yield* t.push("r3");
    yield* execute(t.deps, "runs.terminate", { runId: "r3" });
    expect(yield* said("r3")).toEqual([{ code: "terminated", text: "operator terminated it a moment ago." }]);
  }));

  it.effect("was cancelled while its worker held it, or with the run above it", () => Effect.gen(function* () {
    const parent = yield* t.begin("r1");
    yield* parent.ask({ kind: "child", name: "pictures", factoryId: "auto", title: "The pictures", input: {} });
    yield* parent.waitFor("pictures");
    const child = yield* t.claim();
    yield* execute(t.deps, "runs.cancel", { runId: "r1" });
    expect(yield* said("r1")).toEqual([{ code: "cancelled", text: "operator cancelled it a moment ago." }]);
    yield* t.attemptOf(child?.id ?? "", 1).finish();
    expect(yield* said(child?.id ?? "")).toEqual([{ code: "cancelled", text: "operator cancelled it a moment ago: the run above it had ended." }]);
  }));

  it.effect("passed", () => Effect.gen(function* () {
    const attempt = yield* t.begin("r1");
    yield* attempt.judge("judge", 92);
    yield* attempt.finish();
    later(HOUR);
    expect(yield* findings("r1")).toEqual([{ code: "passed", text: "It passed 1 hour ago. It scored 92, and the pass mark is 80.", since: at(0) }]);
  }));
});
