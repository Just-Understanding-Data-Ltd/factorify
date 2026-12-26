/** What the diagnosis of the whole system says, over a control plane that is brought into each state. */
import { expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { defaultFactorifyConfig } from "@factorify/config";
import { fakeR2Config } from "@factorify/testing/testing";
import { sweepControlPlane } from "../maintenance";
import { later, ok, reopen, t, useWorkflowTest } from "../run-workflow/testing";
import { SystemDiagnosisSchema } from "../../platform/schemas-diagnosis";
import type { ControlPlaneDeps } from "../../platform/use-case";
import { execute, fixedConfigStore } from "../../platform/testing";

useWorkflowTest();

const VERSION = "1.4.0+0a1b2c3";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const diagnose = (deps: ControlPlaneDeps = t.deps) =>
  execute(deps, "admin.diagnose", {}).pipe(Effect.map(({ output }) => Schema.decodeUnknownSync(SystemDiagnosisSchema)(output)));
/** The checks with one of these codes, without the times beside them. */
const checks = (codes: ReadonlyArray<string>, deps?: ControlPlaneDeps) =>
  diagnose(deps).pipe(
    Effect.map((diagnosis) =>
      diagnosis.checks.filter(({ code }) => codes.includes(code)).map(({ code: _code, since: _since, until: _until, ...check }) => check),
    ),
  );

const register = (workerId: string, over: object = {}) =>
  execute(t.deps, "workers.register", {
    workerId,
    hostSlug: "studio",
    name: workerId,
    capabilities: [],
    workflows: ["article@1"],
    version: VERSION,
    caller: "worker",
    ...over,
  });
const backedUp = (r2Key: string) => t.deps.instrumentation.emit({ eventType: "backup_completed", actor: "operator", payload: { integrityOk: true, r2Key, prunedCount: 0 } });
const setQueue = (columns: string) => t.db.raw.exec(`UPDATE queues SET ${columns} WHERE id = 'default'`);
const IN_R2 = "backups/sqlite/x.db";
const withR2 = (everyHours = 24): ControlPlaneDeps => ({
  ...t.deps,
  r2Config: fakeR2Config,
  configStore: fixedConfigStore({ ...defaultFactorifyConfig, backups: { ...defaultFactorifyConfig.backups, everyHours } }),
});

it.effect("says of a system that lacks nothing how each part is, and that nothing needs doing", () => Effect.gen(function* () {
  yield* register("w1", { workflows: ["article@1", "news@2"] });
  yield* backedUp("local");
  yield* t.push("r1");
  yield* t.push("r2");
  yield* t.take("r1");
  later(MINUTE);
  const { checks: all, ...rest } = yield* diagnose();
  expect(all.map(({ text }) => text)).toEqual([
    "The control plane runs 1.4.0+0a1b2c3.",
    "The workbench's page is built.",
    "Every setting in config.toml is in use.",
    "w1 (studio) is online, runs 1.4.0+0a1b2c3 and has article@1 and news@2.",
    "Every queue is open, with 1 run under way and 1 waiting.",
    "No alert is open.",
    "The database was last backed up 1 minute ago, on the control plane's machine only. Without R2 that does not happen by itself.",
  ]);
  expect(all.filter(({ todo }) => todo !== undefined)).toEqual([]);
  expect(rest).toEqual({
    version: VERSION,
    pageBuilt: true,
    workers: [{ workerId: "w1", host: "studio", version: VERSION, status: "online", lastHeartbeatAt: "2026-06-01T12:00:00.000Z" }],
    lastBackupAt: "2026-06-01T12:00:00.000Z",
    workflowsInUse: [{ workflow: "article@1", runs: 2, workers: ["w1"] }],
  });
}));

it.effect("says that the page is not built, and that files were changed after the commit", () => Effect.gen(function* () {
  const deps: ControlPlaneDeps = { ...t.deps, build: { ...t.deps.build, version: `${VERSION}.changed`, pageBuilt: () => false } };
  expect(yield* checks(["version", "page"], deps)).toEqual([
    { text: "The control plane runs 1.4.0+0a1b2c3.changed: files were changed after that commit." },
    {
      text: "The workbench's page is not built, so a browser only gets a note that says so.",
      todo: "Build it in the control plane's checkout: pnpm --filter @factorify/workbench build",
    },
  ]);
}));

it.effect("lists what config.toml says to no effect, and that it was changed since it was read", () => Effect.gen(function* () {
  const warnings = [
    { line: 4, setting: "control_plane.port", message: "control_plane.port does nothing: set FACTORIFY_PORT." },
    { line: 9, setting: "extra", message: "[extra] is read by nothing." },
  ];
  const store = fixedConfigStore();
  const deps: ControlPlaneDeps = {
    ...t.deps,
    configStore: { ...store, getReading: () => ({ config: defaultFactorifyConfig, warnings, queueSettings: [], providerBlocks: [] }), isOutdated: () => true },
  };
  expect(yield* checks(["settings", "settings_changed"], deps)).toEqual([
    {
      text: "2 settings in config.toml do nothing, or not what they say.",
      details: ["line 4: control_plane.port does nothing: set FACTORIFY_PORT.", "line 9: [extra] is read by nothing."],
      todo: "Change or delete those lines, and restart the control plane.",
    },
    { text: "config.toml was changed after the control plane read it.", todo: "Restart the control plane, so that the changes count." },
  ]);
}));

it.effect("says what of the verticals could not be used, each on a line", () => Effect.gen(function* () {
  const deps: ControlPlaneDeps = {
    ...t.deps,
    build: { ...t.deps.build, verticalProblems: ["Failed to load vertical plugin films: Transform failed:\n  1:44: Unexpected }", "verticals/news: arm dry was skipped: it names no agent"] },
  };
  expect(yield* checks(["verticals"], deps)).toEqual([
    {
      text: "When the control plane started, 2 parts of the verticals could not be used.",
      details: ["Failed to load vertical plugin films: Transform failed: 1:44: Unexpected }", "verticals/news: arm dry was skipped: it names no agent"],
      todo: "Put it right, see that pnpm factorify verticals finds nothing wrong, and restart the control plane.",
    },
  ]);
  expect(yield* checks(["verticals"])).toEqual([]);
}));

it.effect("says which workers are behind, draining, away or missing", () => Effect.gen(function* () {
  yield* register("w3", { hostSlug: "mini" });
  later(3 * DAY);
  yield* sweepControlPlane(t.deps, new Date());
  yield* register("w1", { version: "1.3.0+fffffff" });
  yield* register("w2", { hostSlug: "tower" });
  yield* execute(t.deps, "workers.drain", { workerId: "w2", caller: "operator" });
  expect(yield* checks(["worker", "no_worker"])).toEqual([
    { text: "w2 (tower) is draining: it takes nothing new until it is started again.", todo: "Start it again on its machine: pnpm factorify worker start" },
    {
      text: "w3 (mini) is offline: it was last heard from 3 days ago, and ran 1.4.0+0a1b2c3.",
      todo: "Start it again on its machine with pnpm factorify worker start, or forget it: pnpm factorify cp workers.deregister --workerId w3",
    },
    {
      text: "w1 (studio) is online, but runs 1.3.0+fffffff while the control plane runs 1.4.0+0a1b2c3.",
      todo: "Update the one that is behind, on its machine: pnpm factorify update",
    },
  ]);
  t.db.raw.exec("DELETE FROM workers");
  expect(yield* checks(["worker", "no_worker"])).toEqual([{ text: "No worker is registered, so no run is carried out.", todo: "Start one: pnpm factorify worker start" }]);
}));

it.effect("says which workflows a worker has and cannot carry out, unless it is away", () => Effect.gen(function* () {
  const unready = { "film@1": "The layer of film@1 could not be built: Refused" };
  for (const workerId of ["w1", "w2"]) {
    yield* register(workerId);
    yield* execute(t.deps, "workers.heartbeat", { workerId, inFlight: 0, load: { queues: [], cpuBusy: 0, unready } });
  }
  yield* execute(t.deps, "workers.drain", { workerId: "w2", caller: "operator" });
  expect(yield* checks(["layer_failed"])).toEqual([
    { text: "w1 (studio) has film@1, but cannot carry it out now. The layer of film@1 could not be built: Refused.", todo: "Mend that on its machine: the worker tries again by itself, at least every 5 minutes. What only some machines have belongs in an Activity that needs it, and not in the layer." },
  ]);
}));

it.effect("groups the queued runs that no online worker can take, by what is missing", () => Effect.gen(function* () {
  const film = yield* t.begin("film");
  yield* film.elsewhere("render", ["gpu", "editor"]);
  yield* register("w1", { capabilities: ["gpu"] });
  for (const runId of ["n1", "n2", "n3", "n4"]) yield* t.push(runId);
  t.db.raw.exec(`UPDATE factory_runs SET manifest_json = '{"workflow":{"name":"news","version":3}}' WHERE id LIKE 'n%'`);
  yield* t.push("fine");
  expect(yield* checks(["runs_without_worker"])).toEqual([
    {
      text: "No online worker can take 5 queued runs.",
      details: ["article@1: no worker that has it also offers editor (film)", "news@3: no worker has it (n1, n2, n3 and 1 more)"],
      todo: "See more of one: pnpm factorify diagnose film",
    },
  ]);
  later(3 * DAY);
  yield* sweepControlPlane(t.deps, new Date());
  expect(yield* checks(["runs_without_worker"])).toEqual([
    { text: "6 runs are queued, and no worker is online to take them.", todo: "Start a worker: pnpm factorify worker start" },
  ]);
}));

// @spec INV-DISPATCH-052
it.effect("names the workflow versions that runs asleep or in review still need, once no online worker has them", () => Effect.gen(function* () {
  const asleep = yield* t.begin("asleep");
  yield* asleep.ask({ kind: "timer", name: "a-week", durationMs: 7 * DAY });
  yield* asleep.waitFor("a-week");
  const review = yield* t.begin("review");
  yield* review.ask({ kind: "review", name: "approve" });
  yield* review.waitFor("approve");
  yield* (yield* t.begin("over")).finish();
  expect(yield* checks(["workflow_missing"])).toEqual([]);
  yield* register("w1", { workflows: ["article@2"] });
  expect(yield* checks(["workflow_missing"])).toEqual([
    {
      text: "2 runs that wait need a workflow that no online worker has.",
      details: ["article@1: asleep and review"],
      todo: "Start a worker that has it. If a new version took its place, name the old one in previousWorkflows of its factory until those runs are over, and start the workers again.",
    },
  ]);
  expect((yield* diagnose()).workflowsInUse).toEqual([{ workflow: "article@1", runs: 2, workers: [] }]);
  yield* register("w2", { workflows: ["article@1"] });
  expect(yield* checks(["workflow_missing"])).toEqual([]);
}));

it.effect("says which queues are stopped or slowed, and which of that needs doing something", () => Effect.gen(function* () {
  const codes = ["queues", "queue_paused", "queue_draining", "queue_slowed", "queue_lowered"];
  setQueue("status = 'paused'");
  expect(yield* checks(codes)).toEqual([{ text: 'The queue "default" is paused. No run waits in it.' }]);
  yield* t.push("r1");
  expect(yield* checks(codes)).toEqual([
    { text: 'The queue "default" is paused, and 1 run waits in it.', todo: "Resume it: pnpm factorify cp queues.resume --queueId default" },
  ]);
  setQueue("status = 'active', consecutive_failures = 3, last_failure_sig = 'provider_auth'");
  expect(yield* checks(codes)).toEqual([
    {
      text: 'The queue "default" takes one run at a time: 3 runs in a row failed the same way (provider_auth). It speeds up again when a run passes or waits for a person.',
      todo: "See why they failed: pnpm factorify cp runs.list --status failed --limit 5",
    },
  ]);
  yield* reopen({ ...defaultFactorifyConfig, adaptiveQueues: { ...defaultFactorifyConfig.adaptiveQueues, enabled: true } });
  setQueue("cwnd = 2, last_signal = 'rate_limit'");
  expect(yield* checks(codes)).toEqual([{ text: 'The queue "default" lowered its own limit to 2 of 8, last because of a rate limit.' }]);
}));

it.effect("says that a spend cap stops everything for today, or one queue", () => Effect.gen(function* () {
  yield* reopen({ ...defaultFactorifyConfig, spend: { enforced: true, perRunMaxMillicents: null, dailyUtcMaxMillicents: 500_000, allowedBilledProviders: [] } });
  setQueue("spend_cap_millicents = 200000");
  const first = yield* t.begin("r1");
  yield* first.startStep("draw");
  yield* first.finishStep("draw", ok(), { costMillicents: 600_000 });
  yield* first.finish();
  expect((yield* checks(["daily_cap", "queue_spent"])).map(({ text }) => text)).toEqual([
    "Today's spend cap is reached: $6.00 of $5.00, with what the runs under way may still spend. Nothing starts before midnight UTC, in 12 hours.",
    'The queue "default" has spent its cap for today: $6.00 of $2.00, with what its runs may still spend. It starts nothing before midnight UTC, in 12 hours.',
  ]);
}));

it.effect("lists the alerts nobody has acknowledged", () => Effect.gen(function* () {
  const raise = (title: string) =>
    t.deps.alerts.raiseDeduped({ dedupeKey: title, kind: "andon", severity: "warning", title, detail: `More about ${title}.`, fromAddress: "", cooldownMinutes: 1 });
  const first = yield* raise("One");
  later(HOUR);
  const second = yield* raise("Two");
  later(HOUR);
  expect(yield* checks(["alerts"])).toEqual([
    {
      text: "2 alerts are open.",
      details: [`Two: More about Two. (1 hour ago, ${second.id})`, `One: More about One. (2 hours ago, ${first.id})`],
      todo: `Once one is dealt with: pnpm factorify cp alerts.acknowledge --alertId ${second.id}`,
    },
  ]);
  yield* execute(t.deps, "alerts.acknowledge", { alertId: second.id });
  expect((yield* checks(["alerts"]))[0]?.text).toBe("1 alert is open.");
  // The list of them stops at a hundred.
  for (let more = 0; more < 120; more++) yield* raise(`More ${more}`);
  const [many] = yield* checks(["alerts"]);
  expect([many?.text, many?.details?.at(-1)]).toEqual(["121 alerts are open.", "and 116 more"]);
}));

it.effect("says when the last backup was, or that there is none", () => Effect.gen(function* () {
  const todo = "Make one now: pnpm factorify cp admin.backupDb. For one every day, set the R2 variables (docs/SETTINGS.md).";
  expect(yield* checks(["backup"])).toEqual([{ text: "The database was never backed up, and without R2 that does not happen by itself.", todo }]);
  yield* backedUp("local");
  later(8 * DAY);
  expect(yield* checks(["backup"])).toEqual([
    { text: "The database was last backed up 8 days ago, on the control plane's machine only. Without R2 that does not happen by itself.", todo },
  ]);
}));

it.effect("expects a copy in R2 as often as the settings say, but gives a new start and one that failed two hours", () => Effect.gen(function* () {
  const todo = "See in the control plane's log why it fails, or try it now: pnpm factorify cp admin.backupDb";
  expect(yield* checks(["backup"], withR2())).toEqual([{ text: "The database was never backed up. A copy goes to R2 soon." }]);
  yield* backedUp(IN_R2);
  later(23 * HOUR);
  expect(yield* checks(["backup"], withR2())).toEqual([{ text: "The database was last backed up 23 hours ago, to R2." }]);
  later(2 * HOUR);
  expect(yield* checks(["backup"], withR2())).toEqual([{ text: "The database was last backed up 25 hours ago, to R2. A copy goes to R2 soon." }]);
  later(2 * HOUR);
  expect(yield* checks(["backup"], withR2())).toEqual([{ text: "The database was last backed up 27 hours ago, to R2. That should happen every day.", todo }]);
  const said = yield* Effect.forEach([1, 6, 48], (everyHours) => checks(["backup"], withR2(everyHours)));
  expect(said.flat().map(({ text }) => text.replace("The database was last backed up 27 hours ago, to R2.", "").trim())).toEqual([
    "That should happen every hour.",
    "That should happen every 6 hours.",
    "",
  ]);
}));

it.effect("does not take a copy on this machine, such as an import leaves, for one in R2", () => Effect.gen(function* () {
  yield* backedUp(IN_R2);
  later(MINUTE);
  yield* backedUp("local");
  later(MINUTE);
  const text = "The database was last backed up 1 minute ago, on the control plane's machine only.";
  expect(yield* checks(["backup"], withR2())).toEqual([{ text: `${text} A copy goes to R2 soon.` }]);
  later(3 * HOUR);
  expect((yield* checks(["backup"], withR2()))[0]?.text).toMatch(/That should happen every day\.$/);
}));

it.effect("says that nothing backs up by itself when the settings turn it off", () => Effect.gen(function* () {
  const todo = "Make one now: pnpm factorify cp admin.backupDb. For one every day, set every_hours = 24 under [backups] in config.toml, and restart the control plane.";
  const off = "with every_hours = 0 under [backups] that does not happen by itself.";
  expect(yield* checks(["backup"], withR2(0))).toEqual([{ text: `The database was never backed up, and ${off}`, todo }]);
  yield* backedUp(IN_R2);
  later(DAY);
  expect(yield* checks(["backup"], withR2(0))).toEqual([{ text: `The database was last backed up 1 day ago, to R2. W${off.slice(1)}` }]);
}));
