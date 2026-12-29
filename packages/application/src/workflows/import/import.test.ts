import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "@effect/vitest";
import { getTableColumns, getTableName, is } from "drizzle-orm";
import { SQLiteTable } from "drizzle-orm/sqlite-core";
import { Effect } from "effect";
import { beforeEach, vi } from "vitest";
import { storedRowWriter } from "@domains/factory-runs";
import { defaultFactorifyConfig } from "@factorify/config";
import { type DiskWork, keptIn } from "@factorify/testing/disk/testing";
import { closeWithTest, fakeR2Config, must, openFakeR2, tempDir } from "@factorify/testing/testing";
import { locateRunArtifact } from "../artifacts";
import { newestBackup } from "../backup";
import { SCHEMA_VERSION } from "../../platform/db/migrations";
import { controlPlaneSchema } from "../../platform/db/schema";
import { makeLocalFileMover } from "../local-files";
import { sweepControlPlane } from "../maintenance";
import { registerVerticalPlugin } from "../plugins";
import { locateForWorker, receiveRunFile } from "../run-files";
import { factory, later, ok, openWorkflowTest, T0, type WorkflowTest } from "../run-workflow/testing";
import { addQueue, fixedConfigStore, openTestDb } from "../../platform/testing";
import { importControlPlane, type ImportInput } from "./index";
import { TABLES } from "./tables";

const did = vi.hoisted((): DiskWork => []);
vi.mock("node:fs/promises", async (original) => (await import("@factorify/testing/disk/testing")).notedFsPromises(await original(), did));
vi.mock("node:fs", async (original) => (await import("@factorify/testing/disk/testing")).notedFs(await original(), did));

const HOUR = 3_600_000;
/** What `fill` leaves in the folder of the other: the control plane keeps the text of a run that passed itself. */
const THEIR_FILES = ["theirs-passed/attempt-1/article.md", "theirs-passed/attempt-1/film.mp4", "theirs-under-way/attempt-1/part.mp4"];

// Every test makes databases on the disk, which takes seconds when other work keeps the disk busy.
vi.setConfig({ testTimeout: 30_000 });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
});
afterEach(() => {
  vi.useRealTimers();
});

const openAt = (folder: string) => Effect.gen(function* () {
  const dbPath = join(folder, "factorify.db");
  return { t: yield* openWorkflowTest(undefined, dbPath), dbPath };
});

/** A worker sends a file for the attempt that it holds. */
const sendFile = (t: { readonly deps: Parameters<typeof receiveRunFile>[0] }, runId: string, name: string, text: string) =>
  receiveRunFile(t.deps, {
    workerId: "w1",
    runId,
    attempt: 1,
    name,
    sha256: createHash("sha256").update(text).digest("hex"),
    mimeType: "video/mp4",
    declaredBytes: text.length,
    body: new Blob([text]).stream(),
  });

/** Runs of every kind: one that passed with its film, one that waits for a person, one that sleeps, and one under way. */
const fill = (t: WorkflowTest, name: string) =>
  Effect.gen(function* () {
    const passed = yield* t.begin(`${name}-passed`);
    const film = yield* sendFile(t, passed.runId, "film.mp4", `the film of ${name}`);
    yield* passed.step("film", film.uri);
    yield* passed.finish(ok(film.uri));
    const waiting = yield* t.begin(`${name}-waiting`);
    yield* waiting.ask({ kind: "review", name: "ok", show: "draft one" });
    yield* waiting.waitFor("ok");
    const sleeping = yield* t.begin(`${name}-sleeping`);
    yield* sleeping.ask({ kind: "timer", name: "cool", durationMs: 2 * HOUR });
    yield* sleeping.waitFor("cool");
    const underWay = yield* t.begin(`${name}-under-way`);
    yield* sendFile(t, underWay.runId, "part.mp4", `a part of ${name}`);
  });

/** Two control planes that have both been used, and both been stopped for an hour. */
const twoControlPlanes = <A = void, E = never>(alsoThere?: (t: WorkflowTest) => Effect.Effect<A, E>) => Effect.gen(function* () {
  const root = tempDir();
  const other = yield* openAt(join(root, "other"));
  yield* fill(other.t, "theirs");
  if (alsoThere) yield* alsoThere(other.t);
  const files = other.t.deps.artifactsRoot;
  other.t.db.raw.close();
  const ours = yield* openAt(join(root, "ours"));
  yield* fill(ours.t, "ours");
  const { artifactsRoot } = ours.t.deps;
  ours.t.db.raw.close();
  later(HOUR);

  const input: ImportInput = { from: other.dbPath, files, dbPath: ours.dbPath, artifactsRoot, apply: false };
  return {
    input,
    look: () => importControlPlane(input),
    bring: (more: Partial<ImportInput> = {}) => importControlPlane({ ...input, apply: true, ...more }),
    /** The control plane that stays, started again with its folder of files. */
    start: () => Effect.gen(function* () {
      const { t } = yield* openAt(join(root, "ours"));
      return { ...t, deps: { ...t.deps, artifactsRoot } };
    }),
  };
});

/** Runs SQL on a database that nobody has open. */
const change = (path: string, sql: string): void => {
  const raw = new DatabaseSync(path);
  raw.exec(sql);
  raw.close();
};

/** Every row of a database, by table, in the order they were written. */
const rowsOf = (path: string) => {
  const raw = new DatabaseSync(path);
  const all = Object.values<SQLiteTable>(controlPlaneSchema).map((table) => [getTableName(table), raw.prepare(`SELECT * FROM ${getTableName(table)} ORDER BY rowid`).all()] as const);
  raw.close();
  return new Map(all);
};
const rows = (path: string, table: string) => must(rowsOf(path).get(table), table);
const taken = ({ tables }: Effect.Success<ReturnType<typeof importControlPlane>>) =>
  Object.fromEntries(tables.filter((each) => each.taken > 0).map((each) => [getTableName(each.decision.table), each.taken]));
/** Every file under a folder with what is in it. */
const filesUnder = (folder: string) =>
  new Map(
    readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .map((path) => [path.slice(folder.length + 1), readFileSync(path, "utf8")]),
  );

describe("what becomes of each table", () => {
  it("is decided for every table of the database, once, and after the table that its rows are taken with", () => {
    const names = TABLES.map(({ table }) => getTableName(table));
    expect([...names].sort()).toEqual(Object.values<SQLiteTable>(controlPlaneSchema).filter((table) => is(table, SQLiteTable)).map((table) => getTableName(table)).sort());
    for (const [index, decision] of TABLES.entries()) {
      const columns = Object.keys(getTableColumns(decision.table));
      // Without a key, nothing would tell that a row is here already.
      expect(Object.values(getTableColumns(decision.table)).filter(({ primary }) => primary), names[index]).toHaveLength(1);
      if (decision.take === "with_run") expect(columns).toContain(decision.run);
      if (decision.take === "unless_here") expect(columns).toEqual(expect.arrayContaining([...decision.aside, ...Object.keys(decision.arrives ?? {})].filter((name) => name !== "updated_at" || columns.includes(name))));
      if (decision.take !== "with_parent") continue;
      expect(columns).toContain(decision.column);
      expect(names.slice(0, index)).toContain(getTableName(decision.parent));
    }
  });

  // @spec INV-DUR-043
  it.effect("holds for a row of each: it arrives as it was, or it is one of those that stay behind", () => Effect.gen(function* () {
    const root = tempDir();
    const [from, dbPath] = [join(root, "other.db"), join(root, "ours.db")];
    yield* openTestDb(dbPath).pipe(Effect.flatMap((db) => db.close()));
    const db = yield* openTestDb(from);
    for (const { table } of TABLES) {
      const value = ({ name, dataType }: { readonly name: string; readonly dataType: string }) => {
        if (name === "lease_expires_at") return null;
        if (name.endsWith("run_id")) return "a row of factory_runs";
        if (name === "trigger_id") return "a row of webhook_triggers";
        if (name === "suite_id") return "a row of benchmark_suites";
        return dataType.startsWith("number") ? 1 : dataType === "boolean" ? true : name;
      };
      const columns = Object.values(getTableColumns(table));
      storedRowWriter(db.orm, table)(Object.fromEntries(columns.map((column) => [column.name, column.primary ? `a row of ${getTableName(table)}` : value(column)])));
    }
    yield* db.close();
    const theirs = rowsOf(from);
    const input = { from, dbPath, artifactsRoot: root, apply: true };
    expect(yield* importControlPlane(input)).toMatchObject({ problems: [], done: true });
    const [ours, left] = [rowsOf(dbPath), new Array<string>()];
    for (const [table, [row]] of theirs) {
      const paused = table === "workflow_schedules" ? { status: "paused" } : table === "webhook_triggers" ? { enabled: 0 } : {};
      const found = ours.get(table)?.find((each) => Object.values(each).includes(`a row of ${table}`));
      if (found) expect(found, table).toEqual({ ...row, ...paused });
      else left.push(table);
    }
    expect(left.sort()).toEqual([
      "agents",
      "alerts",
      "outbound_webhook_cursor",
      "outbound_webhook_deliveries",
      "outbound_webhooks",
      "provider_credentials",
      "provider_oauth_flows",
      "service_accounts",
      "workers",
    ]);
    expect(yield* importControlPlane(input)).toMatchObject({ problems: [], done: false });
    expect(rowsOf(dbPath)).toEqual(ours);
  }));
});

describe("bringing the work of another control plane into this one", () => {
  it.effect("says what it would take, and changes nothing", () => Effect.gen(function* () {
    const { input, look } = yield* twoControlPlanes();
    const [before, files] = [rowsOf(input.dbPath), filesUnder(input.artifactsRoot)];
    const said = yield* look();
    expect(said).toMatchObject({ problems: [], runsHere: 0, done: false });
    expect(taken(said)).toMatchObject({ factory_runs: 4, workflow_journal: 7, approval_gates: 1 });
    expect(said.files.copy.map(({ path }) => path).sort()).toEqual(THEIR_FILES);
    expect(rowsOf(input.dbPath)).toEqual(before);
    expect(filesUnder(input.artifactsRoot)).toEqual(files);
    expect(existsSync(join(dirname(input.dbPath), "backups"))).toBe(false);
  }));

  // @spec INV-DUR-041, INV-DUR-042
  it.effect("takes every run with all that hangs on it, and leaves the other and the runs that are here as they are", () => Effect.gen(function* () {
    const { input, bring } = yield* twoControlPlanes();
    const from = rowsOf(input.from);
    const before = rowsOf(input.dbPath);
    const otherFiles = [readFileSync(input.from), filesUnder(input.files ?? "")];
    const told: Array<string> = [];
    expect(yield* bring({ tell: (line) => told.push(line) })).toMatchObject({ problems: [], done: true });
    expect([readFileSync(input.from), filesUnder(input.files ?? "")]).toEqual(otherFiles);
    expect(readdirSync(dirname(input.from))).toEqual(["factorify.db"]);

    const after = rowsOf(input.dbPath);
    for (const table of ["factory_runs", "workflow_journal", "approval_gates", "run_activities", "artifacts", "run_spans", "spend_entries"]) {
      expect(after.get(table), table).toEqual([...must(before.get(table), table), ...must(from.get(table), table)]);
    }
    // The backup and the import are recorded after what was here, and what the other had done comes last.
    expect(must(after.get("factory_events"), "events").slice(0, before.get("factory_events")?.length)).toEqual(before.get("factory_events"));
    expect(rows(input.dbPath, "audit_log").at(-1)).toMatchObject({ actor: "operator", action: "import.completed", resource_id: "factorify.db" });
    for (const table of ["workers", "provider_credentials", "service_accounts", "alerts"]) expect(after.get(table), table).toEqual(before.get(table));

    const backup = must(/: (\/.*\.db)$/.exec(told[0] ?? "")?.[1], "where the backup is");
    expect(dirname(backup)).toBe(join(dirname(input.dbPath), "backups"));
    expect(rows(backup, "factory_runs")).toEqual(before.get("factory_runs"));
  }));

  // @spec INV-DUR-043
  it.effect("does nothing the second time", () => Effect.gen(function* () {
    const { input, bring } = yield* twoControlPlanes();
    yield* bring();
    const [once, files] = [rowsOf(input.dbPath), filesUnder(input.artifactsRoot)];
    // The other went on with a run, and made a file for an attempt that the run here has yet to make.
    const later = join(input.files ?? "", "theirs-passed", "attempt-2");
    mkdirSync(later);
    writeFileSync(join(later, "film.mp4"), "another film");
    const again = yield* bring();
    expect(again).toMatchObject({ problems: [], runsHere: 4, evidence: [], done: false, files: { copy: [], missing: [] } });
    expect(taken(again)).toEqual({});
    expect(rowsOf(input.dbPath)).toEqual(once);
    expect(filesUnder(input.artifactsRoot)).toEqual(files);
  }));

  // @spec INV-DUR-044
  it.effect("lets every run go on here from its last finished step, with its files", () => Effect.gen(function* () {
    const { input, bring, start } = yield* twoControlPlanes();
    yield* bring();
    rmSync(input.files ?? "", { recursive: true });
    const t = yield* start();
    const { source } = yield* locateRunArtifact(t.deps, "theirs-passed", "film.mp4");
    expect(source.kind === "local" && readFileSync(source.path, "utf8")).toBe("the film of theirs");

    yield* t.decide("theirs-waiting", "ok", "approved", { note: "good" });
    const waiting = yield* t.take("theirs-waiting");
    expect(yield* waiting.startStep("write")).toMatchObject({ next: "finished", outcome: ok("draft one") });
    expect(yield* waiting.ask({ kind: "review", name: "ok" })).toMatchObject({ state: "ready", outcome: { value: { note: "good" } } });
    yield* waiting.step("publish");
    expect(yield* waiting.finish()).toBe("passed");

    // Nobody has it any more, so the end of its lease queues it again.
    yield* sweepControlPlane(t.deps, new Date());
    expect(t.runRow("theirs-under-way")).toMatchObject({ status: "queued", attempts: 1 });
    expect(t.runRow("theirs-sleeping").status).toBe("sleeping");
    later(2 * HOUR);
    yield* sweepControlPlane(t.deps, new Date());
    expect(t.runRow("theirs-sleeping").status).toBe("queued");
  }));

  // @spec INV-DUR-044
  // The database names them as soon as the import is done, and the other's copies may be deleted then.
  // @spec INV-DUR-034
  it.effect("writes its files through to the disk before it gives them their names", () => Effect.gen(function* () {
    const { bring, input } = yield* twoControlPlanes();
    did.length = 0;
    yield* bring();
    const kept = new Map(keptIn(did, input.artifactsRoot).map(({ name, isSafe }) => [name, isSafe]));
    expect(kept).toEqual(new Map(THEIR_FILES.map((path) => [basename(path), true])));
  }));

  // @spec INV-DUR-060
  it.effect("does not count a backup of the other as one of this database, so that what came in is copied to R2 soon", () => Effect.gen(function* () {
    const { bring, start } = yield* twoControlPlanes((t) =>
      t.deps.instrumentation.emit({ eventType: "backup_completed", actor: "system:backup", payload: { r2Key: "backups/sqlite/theirs.db" } }),
    );
    yield* bring();
    const { deps } = yield* start();
    expect(yield* newestBackup(deps, new Date())).toMatchObject({ isInR2: false });
  }));

  it.effect("lets its files move on to R2 when this control plane keeps them there", () => Effect.gen(function* () {
    const { input, bring, start } = yield* twoControlPlanes();
    yield* bring({ r2Bucket: fakeR2Config.bucket });
    const t = yield* start();
    const r2 = yield* Effect.promise(() => openFakeR2());
    vi.stubGlobal("fetch", r2.fetch);
    const storage = { ...defaultFactorifyConfig.storage, moveLocalFilesToR2: true };
    const deps = { ...t.deps, r2Config: fakeR2Config, configStore: fixedConfigStore({ ...defaultFactorifyConfig, storage }) };
    yield* makeLocalFileMover(deps)(new Date("2036-01-01T00:00:00.000Z"));
    vi.unstubAllGlobals();
    const key = "runs/theirs-passed/attempt-1/film.mp4";
    expect(r2.objects.get(key)?.toString()).toBe("the film of theirs");
    expect((yield* locateRunArtifact(deps, "theirs-passed", "film.mp4")).source).toMatchObject({ kind: "r2", key });
    t.db.raw.close();
    expect(yield* bring({ r2Bucket: fakeR2Config.bucket })).toMatchObject({ done: false, files: { copy: [] } });
    expect(existsSync(join(input.artifactsRoot, "theirs-passed", "attempt-1", "film.mp4"))).toBe(false);
  }));

  // @spec INV-DUR-044
  it.effect("says which files are only in a bucket of the other, and has them here once they came along in the folder", () => Effect.gen(function* () {
    const theirs = { ...fakeR2Config, bucket: "theirs" };
    const theirR2 = yield* Effect.promise(() => openFakeR2());
    vi.stubGlobal("fetch", theirR2.fetch);
    const { input, bring, start } = yield* twoControlPlanes((t) => sendFile({ ...t, deps: { ...t.deps, r2Config: theirs } }, "theirs-under-way", "still.png", "a picture of theirs"));
    vi.unstubAllGlobals();
    const [place, withOurs] = ["theirs-under-way/attempt-1/still.png", { r2Bucket: fakeR2Config.bucket }];
    const address = `r2://theirs/runs/${place}`;
    expect(theirR2.uploads()).toEqual([expect.stringContaining(`runs/${place}`)]);

    expect(yield* bring(withOurs)).toMatchObject({ done: true, files: { inOtherBuckets: [address] } });
    const before = yield* start();
    const unreachable = yield* Effect.flip(locateRunArtifact(before.deps, "theirs-under-way", "still.png"));
    expect(unreachable.message).toContain(address);
    before.db.raw.close();

    // Somebody copies what is under runs/ in that bucket into the folder.
    writeFileSync(join(input.files ?? "", place), "a picture of theirs");
    expect(yield* bring(withOurs)).toMatchObject({ done: true, files: { inOtherBuckets: [], copy: [{ path: place }] } });
    const t = yield* start();
    const isHere = { kind: "local", path: join(realpathSync(input.artifactsRoot), place) };
    expect((yield* locateRunArtifact(t.deps, "theirs-under-way", "still.png")).source).toMatchObject(isHere);
    // A step is given it by the address that the journal kept.
    yield* t.decide("theirs-waiting", "ok", "approved").pipe(Effect.andThen(t.take("theirs-waiting")));
    const { attempts } = t.runRow("theirs-waiting");
    expect(yield* locateForWorker(t.deps, { workerId: "w1", runId: "theirs-waiting", attempt: attempts, uri: address })).toMatchObject(isHere);
  }));

  // @spec INV-DUR-041
  it.effect("refuses a run whose id another run has here, names it, and takes nothing", () => Effect.gen(function* () {
    const { input, bring } = yield* twoControlPlanes((t) => t.push("ours-passed", "fac", { of: "theirs" }));
    const before = rowsOf(input.dbPath);
    expect(yield* bring()).toMatchObject({ problems: ["Another run has the same id here: ours-passed."], done: false });
    expect(rowsOf(input.dbPath)).toEqual(before);
  }));

  // @spec INV-DUR-041
  it.effect("refuses a row of a run it would take when another row has its id here", () => Effect.gen(function* () {
    const { input, bring } = yield* twoControlPlanes();
    change(input.dbPath, `UPDATE artifacts SET id = '${String(rows(input.from, "artifacts")[0]?.["id"])}' WHERE id = '${String(rows(input.dbPath, "artifacts")[0]?.["id"])}'`);
    const before = rowsOf(input.dbPath);
    const { problems, done } = yield* bring();
    expect({ problems, done }).toEqual({ problems: [`1 row of artifacts have the id of another row here: ${String(before.get("artifacts")?.[0]?.["id"])}.`], done: false });
    expect(rowsOf(input.dbPath)).toEqual(before);
  }));

  // @spec INV-DUR-041
  it.effect("leaves behind what a run says it made elsewhere when a run of ours has the same, and names it", () => Effect.gen(function* () {
    const { input, bring } = yield* twoControlPlanes();
    const made = (path: string, id: string, runId: string, externalId: string) =>
      change(
        path,
        `INSERT INTO run_external_refs (id, run_id, factory_id, system, kind, external_id, published_at, created_at)
          VALUES ('${id}', '${runId}', 'fac', 'cms', 'article', '${externalId}', '2026-06-01', '2026-06-01')`,
      );
    made(input.from, "ref-1", "theirs-passed", "a-1");
    made(input.from, "ref-2", "theirs-passed", "a-2");
    made(input.dbPath, "ref-3", "ours-passed", "a-1");
    const { problems, done, tables } = yield* bring();
    expect({ problems, done }).toEqual({ problems: [], done: true });
    expect(tables.flatMap(({ decision, differ }) => differ.map((key) => `${decision.noun[0]} ${key}`))).toEqual(["external ref cms/article/a-1"]);
    expect(rows(input.dbPath, "run_external_refs").map(({ id, run_id }) => [id, run_id])).toEqual([["ref-3", "ours-passed"], ["ref-2", "theirs-passed"]]);
    expect(yield* bring()).toMatchObject({ problems: [], done: false });
  }));

  // @spec INV-DUR-041
  it.effect("refuses while a worker of the other may still hold a run", () => Effect.gen(function* () {
    const { input, bring } = yield* twoControlPlanes();
    const before = rowsOf(input.dbPath);
    vi.setSystemTime(T0 + 1000);
    const { problems, done } = yield* bring();
    expect(done).toBe(false);
    expect(problems.join("\n")).toMatch(/^A worker of the other control plane may still hold theirs-under-way\. Stop it, and try again after 2026-06-01T12:.*Z\.$/);
    expect(rowsOf(input.dbPath)).toEqual(before);
  }));

  // @spec INV-DUR-041, INV-DUR-043
  it.effect("takes what belongs to no run once, and gives a run that is here nothing of the other's", () => Effect.gen(function* () {
    const { input, bring } = yield* twoControlPlanes();
    for (const [id, runId] of [["no-run", "NULL"], ["run-gone", "'gone'"], ["run-of-ours", "'ours-passed'"]]) {
      change(input.from, `INSERT INTO spend_entries (id, run_id, provider_id, cost_kind, millicents, created_at) VALUES ('${id}', ${runId}, 'p', 'billed', 5, '2026-06-01')`);
    }
    for (const once of [true, false]) {
      expect(yield* bring()).toMatchObject({ problems: [], done: once });
      expect(rows(input.dbPath, "spend_entries").map(({ id }) => id)).toEqual(["no-run", "run-gone"]);
    }
  }));

  it.effect("refuses while anything has the database that stays open", () => Effect.gen(function* () {
    const { input, bring, start } = yield* twoControlPlanes();
    const running = yield* start();
    expect(yield* Effect.flip(bring())).toMatchObject({ code: "conflict", message: `Another program has ${input.dbPath} open. Stop this control plane first.` });
    running.db.raw.close();
    expect(yield* bring()).toMatchObject({ done: true });
  }));

  // @spec INV-DUR-040
  it.effect("leaves the database as it was when a file is not what was recorded of it, and goes on from the files it had copied", () => Effect.gen(function* () {
    const { input, bring } = yield* twoControlPlanes();
    const before = rowsOf(input.dbPath);
    const film = join(input.files ?? "", "theirs-passed", "attempt-1", "film.mp4");
    const whole = readFileSync(film, "utf8");
    writeFileSync(film, whole.toUpperCase());
    const { code, message } = yield* Effect.flip(bring());
    expect(code).toBe("external_error");
    expect(message).toContain("theirs-passed/attempt-1/film.mp4 could not be copied: it does not hold what was recorded");
    for (const table of ["factory_runs", "workflow_journal", "artifacts", "bandit_arms", "spend_entries"]) expect(rows(input.dbPath, table), table).toEqual(before.get(table));
    expect([...filesUnder(input.artifactsRoot).keys()].filter((path) => path.includes("film.mp4") || path.endsWith(".part"))).toEqual(["ours-passed/attempt-1/film.mp4"]);

    writeFileSync(film, whole);
    const part = join(input.artifactsRoot, "theirs-under-way", "attempt-1", "part.mp4");
    mkdirSync(dirname(part), { recursive: true });
    copyFileSync(join(input.files ?? "", "theirs-under-way", "attempt-1", "part.mp4"), part);
    const copied = statSync(part).ino;
    const { done, files } = yield* bring();
    const names = files.copy.map(({ path }) => path);
    expect(done && names.includes("theirs-passed/attempt-1/film.mp4") && !names.includes("theirs-under-way/attempt-1/part.mp4")).toBe(true);
    expect(statSync(part).ino).toBe(copied);
  }));

  // @spec INV-DUR-040
  it.effect("leaves the database as it was when a row cannot be written", () => Effect.gen(function* () {
    const { input, bring } = yield* twoControlPlanes();
    // Two entries of a journal cannot have one key, and nothing looks for that before.
    change(input.dbPath, "UPDATE workflow_journal SET idempotency_key = 'theirs-waiting' WHERE run_id = 'ours-waiting' AND activity_name = 'ok'");
    change(input.from, "UPDATE workflow_journal SET idempotency_key = 'theirs-waiting' WHERE run_id = 'theirs-waiting' AND activity_name = 'ok'");
    const before = rowsOf(input.dbPath);
    expect(yield* Effect.flip(bring())).toMatchObject({ code: "conflict" });
    for (const table of ["factory_runs", "workflow_journal", "artifacts", "bandit_arms"]) expect(rows(input.dbPath, table), table).toEqual(before.get(table));
  }));

  // @spec INV-DUR-040
  it.effect("refuses a file that has the name of another one here, also when that is as long", () => Effect.gen(function* () {
    const { input, bring } = yield* twoControlPlanes();
    const before = rowsOf(input.dbPath);
    const filmIn = (folder: string) => join(folder, "theirs-passed", "attempt-1", "film.mp4");
    const path = filmIn(input.artifactsRoot);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "something else");
    expect(yield* bring()).toMatchObject({ problems: ["Another file has the same name here: theirs-passed/attempt-1/film.mp4."], done: false });
    expect(readFileSync(path, "utf8")).toBe("something else");
    writeFileSync(path, "x".repeat(statSync(filmIn(input.files ?? "")).size));
    expect(yield* Effect.flip(bring())).toMatchObject({ code: "conflict" });
    expect(rows(input.dbPath, "factory_runs")).toEqual(before.get("factory_runs"));
  }));

  it.effect("names the files that are nowhere when it is not told where they are, and brings them when it is", () => Effect.gen(function* () {
    const { input, bring, start } = yield* twoControlPlanes();
    const { done, files } = yield* bring({ files: undefined });
    expect({ done, missing: [...files.missing].sort() }).toEqual({ done: true, missing: THEIR_FILES });
    const before = rowsOf(input.dbPath);
    expect(yield* bring()).toMatchObject({ done: true, files: { copy: [{}, {}, {}] } });
    expect(rows(input.dbPath, "factory_runs")).toEqual(before.get("factory_runs"));
    const t = yield* start();
    expect((yield* locateRunArtifact(t.deps, "theirs-passed", "film.mp4")).source).toMatchObject({ kind: "local", size: 18 });
  }));
});

describe("what has a name", () => {
  /** On top of what both have: a factory, a rubric, an arm, a queue, a schedule and a webhook of its own, and another rubric under a name that both have. */
  const more = (t: WorkflowTest) =>
    Effect.gen(function* () {
      yield* registerVerticalPlugin(t.db, {
        id: "more",
        name: "More",
        version: "1",
        rubrics: [
          { id: "rb", name: "Rubric", version: "2", passThreshold: 95, criteriaJson: '["clear"]' },
          { id: "rb-more", name: "More", version: "1", passThreshold: 80, criteriaJson: "[]" },
        ],
        factories: [factory("films")],
        arms: [{ id: "arm-films", factoryId: "films", slug: "one", status: "active", configJson: "{}" }],
      });
      yield* addQueue(t.deps, "films", 2);
      yield* t.deps.schedules.createSchedule({ id: "nightly", name: "Nightly", factoryId: "films", cronExpr: "0 3 * * *" });
      yield* t.deps.webhooks.createTrigger({ name: "Shop", factoryId: "films" });
    });

  it.effect("is taken when there is none here, and else stays as it is here and is named when it differs", () => Effect.gen(function* () {
    const { input, bring } = yield* twoControlPlanes(more);
    const before = rowsOf(input.dbPath);
    const { tables } = yield* bring();
    expect(tables.flatMap(({ decision, differ }) => differ.map((key) => `${getTableName(decision.table)} ${key}`))).toEqual(["rubrics rb"]);
    const ids = (table: string, column = "id") => rows(input.dbPath, table).map((row) => row[column]);
    expect(ids("factories")).toEqual(["fac", "auto", "films"]);
    expect(ids("rubrics")).toEqual(["rb", "rb-more"]);
    expect(rows(input.dbPath, "rubrics")[0]).toEqual(before.get("rubrics")?.[0]);
    expect(ids("bandit_arms")).toEqual(["arm-1", "arm-films"]);
    expect(ids("queues")).toContain("films");
    expect(rows(input.dbPath, "workflow_schedules")).toMatchObject([{ id: "nightly", status: "paused" }]);
    expect(rows(input.dbPath, "webhook_triggers")).toMatchObject([{ name: "Shop", enabled: 0 }]);
  }));

  it.effect("stays stopped when it was stopped there, and keeps our stop when it is stopped here too", () => Effect.gen(function* () {
    const { input, bring } = yield* twoControlPlanes(more);
    const stop = (path: string, factoryId: string, reason: string) =>
      change(path, `INSERT INTO factory_stops (id, factory_id, reason, stopped_by, stopped_at) VALUES ('${reason}', '${factoryId}', '${reason}', 'operator', 'then')`);
    stop(input.from, "films", "no captions");
    stop(input.from, "fac", "their reason");
    stop(input.dbPath, "fac", "our reason");
    yield* bring();
    expect(rows(input.dbPath, "factory_stops").map(({ factory_id, reason }) => [factory_id, reason])).toEqual([["fac", "our reason"], ["films", "no captions"]]);
  }));

  it.effect("names a factory's review settings only when somebody changed them there", () => Effect.gen(function* () {
    const { input, look } = yield* twoControlPlanes();
    const differAfter = (sql: string) => Effect.gen(function* () {
      change(input.from, sql);
      return (yield* look()).tables.flatMap(({ decision, differ }) => differ.map((key) => `${getTableName(decision.table)} ${key}`));
    });
    // As an older version wrote them by itself for every factory.
    expect(yield* differAfter(`UPDATE annotation_views SET config_json = '{"tableColumns":[]}', plugin_config_json = '{"tableColumns":[]}'`)).toEqual([]);
    expect(yield* differAfter(`UPDATE annotation_views SET config_json = '{"autoPlay":false}' WHERE factory_id = 'fac'`)).toEqual(["annotation_views fac"]);
  }));

  // @spec INV-DUR-043
  it.effect("adds what an arm counted there to ours, once", () => Effect.gen(function* () {
    const both = yield* twoControlPlanes();
    const arm = () => rows(both.input.dbPath, "bandit_arms").map(({ trials, successes, reward_sum }) => ({ trials, successes, reward_sum }));
    // Its runs name the arm, and drift has taken a fifth of what it had.
    change(both.input.from, "UPDATE bandit_arms SET trials = 4, successes = 3, reward_sum = 2.5; UPDATE factory_runs SET arm_id = 'one' WHERE status = 'passed'");
    change(both.input.dbPath, "UPDATE bandit_arms SET trials = 10, successes = 5, reward_sum = 4.5");
    expect(yield* both.bring()).toMatchObject({ evidence: [{ armId: "arm-1", evidence: { trials: 4, successes: 3, rewardSum: 2.5 } }] });
    expect(arm()).toEqual([{ trials: 14, successes: 8, reward_sum: 7 }]);
    expect(yield* both.bring()).toMatchObject({ evidence: [], done: false });
    expect(arm()).toEqual([{ trials: 14, successes: 8, reward_sum: 7 }]);
  }));
});

// @spec INV-WF-041
it.effect("adds what an arm counted there also when a person rejected all that was made with it", () => Effect.gen(function* () {
  const { input, bring } = yield* twoControlPlanes((t) => t.decide("theirs-waiting", "ok", "rejected"));
  change(input.from, "UPDATE factory_runs SET arm_id = 'default' WHERE status = 'passed'; UPDATE bandit_arms SET trials = 1, successes = 0, reward_sum = 0");
  expect(yield* bring()).toMatchObject({ evidence: [{ armId: "arm-1", evidence: { trials: 1, successes: 0, rewardSum: 0 } }] });
}));

// @spec INV-WF-167
it.effect("credits what a fallback made there to the arm that it counted for, and nothing of it to the one that was chosen", () => Effect.gen(function* () {
  const { input, bring } = yield* twoControlPlanes();
  const extra = (id: string, trials: number) => `INSERT INTO bandit_arms (id, factory_id, slug, status, parent_arm_id, optimizer, config_json, trials, successes, reward_sum, updated_at)
    SELECT '${id}', factory_id, 'one+agy/gemini', 'candidate', id, 'fallback', '{}', ${trials}, ${trials}, ${trials}, 'then' FROM bandit_arms WHERE id = 'arm-1'`;
  change(input.dbPath, extra("arm-ours", 5));
  change(input.from, `${extra("arm-theirs", 1)}; UPDATE factory_runs SET counted_arm_id = 'arm-theirs' WHERE status = 'passed'`);
  yield* bring();
  const trials = Object.fromEntries(rows(input.dbPath, "bandit_arms").map(({ id, trials: counted }) => [String(id), counted]));
  expect(trials).toMatchObject({ "arm-ours": 6 });
  expect(trials).not.toHaveProperty("arm-theirs");
  expect(rows(input.dbPath, "factory_runs").filter(({ id, status }) => String(id).startsWith("theirs") && status === "passed").map(({ arm_id, counted_arm_id }) => [arm_id, counted_arm_id])).toEqual([["arm-1", "arm-ours"]]);
}));

describe("an arm that both have under two ids", () => {
  it.effect("is one arm here, and what was run with the other's is credited to ours", () => Effect.gen(function* () {
    const { input, bring, start } = yield* twoControlPlanes();
    change(input.from, "UPDATE bandit_arms SET id = 'arm-theirs', trials = 1, successes = 1, reward_sum = 1; UPDATE factory_runs SET arm_id = 'arm-theirs'");
    const [ours] = rows(input.dbPath, "bandit_arms");
    expect(yield* bring()).toMatchObject({ done: true, evidence: [{ armId: "arm-1", evidence: { trials: 1 } }] });
    expect(rows(input.dbPath, "bandit_arms")).toHaveLength(1);
    expect(new Set(rows(input.dbPath, "factory_runs").filter(({ id }) => String(id).startsWith("theirs")).map(({ arm_id }) => arm_id))).toEqual(new Set(["arm-1"]));

    const t = yield* start();
    yield* t.decide("theirs-waiting", "ok", "approved");
    const waiting = yield* t.take("theirs-waiting");
    yield* waiting.finish();
    expect(rows(input.dbPath, "bandit_arms")[0]?.["trials"]).toBe(Number(ours?.["trials"]) + 2);
  }));
});

describe("the database of the other", () => {
  // @spec INV-DUR-042
  it.effect("is read with the last writes that a control plane which was killed left in its log", () => Effect.gen(function* () {
    const root = tempDir();
    const { t, dbPath } = yield* openAt(join(root, "running"));
    yield* fill(t, "theirs");
    const killed = join(root, "killed.db");
    for (const ending of ["", "-wal"]) copyFileSync(`${dbPath}${ending}`, `${killed}${ending}`);
    expect(statSync(`${killed}-wal`).size).toBeGreaterThan(0);
    const ours = join(root, "ours.db");
    yield* openTestDb(ours).pipe(Effect.flatMap((db) => db.close()));
    later(HOUR);
    const log = readFileSync(`${killed}-wal`);
    const link = join(root, "link.db");
    symlinkSync(killed, link);
    for (const from of [killed, link]) {
      expect(taken(yield* importControlPlane({ from, dbPath: ours, artifactsRoot: root, apply: false }))).toMatchObject({ factory_runs: 4 });
    }
    expect(readFileSync(`${killed}-wal`)).toEqual(log);
    expect(existsSync(`${killed}-shm`)).toBe(false);
  }));

  // @spec INV-DUR-042
  it.effect("may be read-only and older than this version, and is brought up to date in the copy alone", () => Effect.gen(function* () {
    const { input, bring } = yield* twoControlPlanes();
    // What older versions made stays in a database, also in that of a control plane that was updated since.
    const leftBehind = `ALTER TABLE queues ADD COLUMN cooldown_until TEXT; ALTER TABLE webhook_deliveries ADD COLUMN body_sha256 TEXT;
      ALTER TABLE annotations ADD COLUMN criterion_overrides_json TEXT NOT NULL DEFAULT '{}'`;
    change(input.dbPath, leftBehind);
    change(input.from, `${leftBehind}; ALTER TABLE annotations DROP COLUMN comparison_id; DROP TABLE run_comparisons`);
    const bytes = readFileSync(input.from);
    chmodSync(input.from, 0o400);
    expect(yield* bring()).toMatchObject({ problems: [], done: true });
    expect(readFileSync(input.from)).toEqual(bytes);
  }));

  // @spec INV-DUR-042
  it.effect("is refused when it is damaged, is no control plane's, or comes from a newer version", () => Effect.gen(function* () {
    const { input } = yield* twoControlPlanes();
    const why = (name: string, make: (path: string) => void) => Effect.gen(function* () {
      const path = join(dirname(input.from), name);
      make(path);
      return (yield* Effect.flip(importControlPlane({ ...input, from: path, apply: true }))).message;
    });
    const changed = (sql: string) => (path: string) => {
      cpSync(input.from, path);
      change(path, sql);
    };
    expect(yield* why("notes.txt", (path) => writeFileSync(path, "not a database at all, only some text"))).toMatch(/notes\.txt cannot be read: .*file is not a database/);
    expect(yield* why("empty.db", (path) => writeFileSync(path, ""))).toContain("empty.db is not the database of a control plane");
    expect(yield* why("damaged.db", (path) => {
      const bytes = readFileSync(input.from);
      bytes.fill(0xff, 4096 * 3, 4096 * 12);
      writeFileSync(path, bytes);
    })).toContain("damaged.db is damaged");
    expect(yield* why("newer.db", changed(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`))).toContain(`newer.db cannot be read: The database has tables of version ${SCHEMA_VERSION + 1}`);
    expect(yield* why("gone.db", () => undefined)).toContain("There is no file");
    expect((yield* Effect.flip(importControlPlane({ ...input, from: input.dbPath }))).message).toContain("the database of this control plane itself");
  }));

  it.effect("is not taken into a database that this version has yet to start on", () => Effect.gen(function* () {
    const { input, bring } = yield* twoControlPlanes();
    change(input.dbPath, "ALTER TABLE annotations DROP COLUMN comparison_id");
    expect((yield* Effect.flip(bring())).message).toContain("it has no annotations.comparison_id. Start this control plane once");
    const none = join(tempDir(), "none.db");
    expect((yield* Effect.flip(bring({ dbPath: none }))).message).toContain("has no database yet");
    expect(existsSync(none)).toBe(false);
  }));
});

it.effect("keeps every other program out of a database once it is taken alone", () => Effect.gen(function* () {
  const path = join(tempDir(), "one.db");
  const db = yield* openTestDb(path);
  yield* db.takeAlone();
  const second = closeWithTest(new DatabaseSync(path));
  expect(() => second.prepare("SELECT * FROM queues").all()).toThrow("locked");
}));
