import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "@effect/vitest";
import { openSqliteDb, runMigrations, type SqliteDb } from "@factorify/application/control-plane";
import { run, tempDir, writeFiles } from "@factorify/testing/testing";
import { Effect } from "effect";
import { makeMachine } from "../machine/testing";
import { cliOn } from "./testing";

const AT = "2026-06-01T12:00:00.000Z";
const FILM = "a film";

const addRun = ({ raw }: SqliteDb, id: string) => {
  raw
    .prepare("INSERT INTO factory_runs (id, factory_id, queue_id, title, status, input_sha256, manifest_json, attempts, created_at, updated_at) VALUES (?, 'films', 'default', ?, 'passed', ?, '{}', 1, ?, ?)")
    .run(id, id, id, AT, AT);
  raw
    .prepare("INSERT INTO artifacts (id, run_id, filename, mime_type, backend, storage_key, uri, sha256, bytes, created_at) VALUES (?, ?, 'film.mp4', 'video/mp4', 'local-fs', 'film.mp4', ?, ?, 6, ?)")
    .run(`art-${id}`, id, `file:///there/artifacts/${id}/attempt-1/film.mp4`, createHash("sha256").update(FILM).digest("hex"), AT);
};

const database = (path: string, fill: (db: SqliteDb) => void = () => undefined) => Effect.gen(function* () {
  const db = yield* openSqliteDb(path).pipe(Effect.tap(runMigrations));
  fill(db);
  return db;
});

/** A machine whose control plane was installed with a database and a folder of files of its own, and what was copied to it of another. */
const setup = () => Effect.gen(function* () {
  const { machine } = makeMachine({ checkout: tempDir() });
  const [home, other] = [join(machine.home, "plane"), join(tempDir(), "the other")];
  mkdirSync(other);
  writeFiles(machine.home, { ".config/factorify/control-plane.env": `FACTORIFY_SQLITE_PATH=${home}/ours.db\nFACTORIFY_ARTIFACTS_ROOT=~/films\n` });
  writeFiles(other, { "files/run-1/attempt-1/film.mp4": FILM });
  const theirs = yield* database(join(other, "factorify.db"), (db) => {
    addRun(db, "run-1");
    db.raw.exec(`INSERT INTO workflow_schedules (id, name, factory_id, cron_expr, next_run_at, created_at, updated_at) VALUES ('nightly', 'Nightly', 'films', '0 3 * * *', '${AT}', '${AT}', '${AT}')`);
    db.raw.exec(`INSERT INTO workers (worker_id, host_slug, name, capabilities_json, registered_at, last_heartbeat_at) VALUES ('w9', 'attic', 'w9', '[]', '${AT}', '${AT}')`);
  });
  yield* theirs.close();
  const { cli } = cliOn(machine, {}, "import", join(other, "factorify.db"));
  return { cli, home: machine.home, ours: join(home, "ours.db"), from: join(other, "factorify.db"), files: join(other, "files") };
});

const runsIn = (path: string) => Effect.gen(function* () {
  const db = yield* database(path);
  const ids = db.raw.prepare("SELECT id FROM factory_runs").all().map(({ id }) => id);
  yield* db.close();
  return ids;
});

it.effect("says what it would take, where it would go and what stays behind, and does it with --yes", () => Effect.gen(function* () {
  const { cli, home, ours, from, files } = yield* setup();
  yield* (yield* database(ours)).close();
  const said = yield* Effect.promise(() => cli("--files", files));
  expect({ ...said, stdout: said.stdout.split("\n") }).toEqual({
    exitCode: 0,
    stderr: "",
    lines: [`From ${from} into ${ours}\n`],
    stdout: [
      "To take:",
      "  1 file (1 MB)",
      "  1 run",
      "  1 file record",
      "  1 schedule",
      "",
      "Left behind:",
      "  1 worker: a worker registers when it starts with the address of this control plane",
      "",
      "To know:",
      "  Its schedules and webhooks arrive paused. Turn on those that you want here.",
      "  Sign-ins, API keys and access tokens do not come along. Set them up here, and start the other's workers with the address of this control plane.",
      "",
      `Nothing was changed. To do it: pnpm factorify import '${from}' --files '${files}' --yes`,
      "",
    ],
  });
  expect(yield* runsIn(ours)).toEqual([]);

  const done = yield* Effect.promise(() => cli("--files", files, "--yes"));
  expect(done.exitCode).toBe(0);
  expect(done.stdout).toMatch(/^Taken:\n[^]*Done\. Start this control plane again\.\n$/);
  expect(done.lines[1]).toMatch(/^Kept a copy of this control plane's database: .*\/plane\/backups\/factorify-.*\.db$/);
  expect(yield* runsIn(ours)).toEqual(["run-1"]);
  expect(readFileSync(join(home, "films/run-1/attempt-1/film.mp4"), "utf8")).toBe(FILM);
  expect(yield* Effect.promise(() => cli("--files", files, "--yes"))).toMatchObject({ exitCode: 0, stdout: "There is nothing to take: all of it is here already.\n" });
}));

it.effect("names the bucket of a file that did not come along, and says how to bring it", () => Effect.gen(function* () {
  const { cli, ours, from, files } = yield* setup();
  yield* (yield* database(ours)).close();
  const theirs = yield* database(from, ({ raw }) => raw.exec("UPDATE artifacts SET backend = 'cloudflare-r2', uri = 'r2://attic/runs/run-1/attempt-1/film.mp4'"));
  yield* theirs.close();
  expect((yield* Effect.promise(() => cli())).stdout).toContain(
    "  1 file of these runs is only in R2, in a bucket that this control plane does not use: attic. Copy what is under runs/ there into the folder that you name with --files, or it cannot be opened here.\n",
  );
  expect((yield* Effect.promise(() => cli("--files", files))).stdout).not.toContain("attic");
}));

it("ends with 1 and takes nothing when something is in the way", async () => {
  const { cli, ours } = await Effect.runPromise(setup());
  const early = await cli("--yes");
  expect(early.exitCode).toBe(1);
  expect(early.stderr).toContain(`This control plane has no database yet at ${ours}`);
  expect(existsSync(ours)).toBe(false);

  const running = await Effect.runPromise(database(ours, (db) => {
    addRun(db, "run-1");
    db.raw.exec("UPDATE factory_runs SET input_sha256 = 'another'");
  }));
  expect(await cli("--yes")).toMatchObject({ exitCode: 1, stderr: `Another program has ${ours} open. Stop this control plane first.\nNothing was taken.\n` });
  await run(running.close());
  expect(await cli("--yes")).toMatchObject({ exitCode: 1, stdout: "In the way:\n  Another run has the same id here: run-1.\n\nNothing was taken.\n" });
  // Without --yes it still says what it would take.
  const said = await cli();
  expect(said.exitCode).toBe(1);
  expect(said.stdout).toMatch(/^To take:\n {2}1 schedule\n[^]*\nIn the way:\n {2}Another run has the same id here: run-1\.\n\nNothing was taken\.\n$/);
});
