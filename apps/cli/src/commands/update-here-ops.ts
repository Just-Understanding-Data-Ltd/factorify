/**
 * Pre-flight checks, database backup coordination, and rollback logic extracted from update-here.ts
 * so the CLI command stays a thin linear pipeline.
 */
import { join } from "node:path";
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { counted, listed } from "@factorify/application/control-plane/schemas";
import { Effect, Option, Result } from "effect";
import { installPackages, markReady, moveTo } from "../machine/checkout";
import { isThere } from "../machine/files";
import { lastWords } from "../machine/machine";
import { bringUp, type Running, type RunningWorker, signOf } from "../machine/running";
import { serviceManager } from "../machine/services";
import { type CommandContext, refuse } from "./command";
import { databaseOf } from "./install";
import { describeFleet } from "./status";
import { isCurrent, type Part } from "./update-check";
import { askVerticals, clashOf, ownVerticals, type Vertical } from "./verticals";

export const AS_IT_WAS = "Everything is as it was, and nothing was restarted.";
export const HOW_TO_RESTORE = "docs/ARCHITECTURE.md#going-back-after-an-update";

/** A folder of verticals, as an update finds it before it changes anything. */
export interface TriedVerticals {
  readonly folder: string;
  readonly before: ReadonlyArray<Vertical> | undefined;
  /** Those of them that were just changed. */
  readonly fresh: ReadonlyArray<string>;
  /** A worker that takes its verticals from there is to be restarted. */
  readonly restartsWorker: boolean;
}

/** Whether a version refuses a database that a newer one has used. */
export const isTooOldFor = (older: number | undefined, newer: number | undefined): boolean =>
  older !== undefined && newer !== undefined && older < newer;

/** Loaded while the code is still that of this version. */
export const databaseTools = Effect.tryPromise(() => import("@factorify/application/control-plane")).pipe(
  Effect.match({
    onSuccess: (loaded) => ({
      tablesOf: loaded.tablesOf,
      copyFile: (path: string) => Effect.mapError(loaded.copyDatabaseFile(path), ({ message }) => refuse(message)),
    }),
    onFailure: () => ({
      tablesOf: () => Effect.succeed(undefined),
      copyFile: () => Effect.fail(refuse("A package is missing.")),
    }),
  }),
);

export type DatabaseTools = Effect.Success<typeof databaseTools>;

export const whyNoneRestarted = (parts: ReadonlyArray<Part>, stopped: ReadonlyArray<string>): string => {
  if (parts.length > 0) return "the services run it already";
  if (stopped.length === 0) return "no service here runs from this checkout";
  const verb = stopped.length === 1 ? "is stopped. It runs" : "are stopped. They run";
  return `${listed(stopped)} ${verb} the new version once started`;
};

const lostItemsOf = (earlier: Vertical | undefined, holds: ReadonlyArray<string>): ReadonlyArray<string> => {
  if (earlier === undefined) return holds.length === 0 ? ["anything"] : [];
  return earlier.holds.filter((item) => !holds.includes(item));
};

const checkOneVertical = (
  { machine, print }: CommandContext,
  opts: { readonly folder: string; readonly before: ReadonlyArray<Vertical> | undefined; readonly fresh: ReadonlyArray<string> },
  vertical: Vertical,
) => {
  const { name, holds, problems, hints = [] } = vertical;
  const earlier = opts.before?.find((each) => each.name === name);
  const lost = lostItemsOf(earlier, holds);
  const words = problems.map((problem) => `  ${problem}`).join("\n");
  const label = opts.folder === ownVerticals(machine) ? `verticals/${name}` : join(opts.folder, name);
  if (lost.length > 0) return refuse(`The new version does not take ${listed(lost, 8)} of ${label}:\n${words}`);
  if (opts.fresh.includes(name) && problems.length > 0) return refuse(`verticals/${name} has a problem:\n${words}`);
  if (problems.length > 0) print(words);
  for (const hint of hints) print(`  ${hint}`);
  return undefined;
};

export const compareVerticals = Effect.fnUntraced(function* (
  context: CommandContext,
  { folder, before, fresh, restartsWorker }: TriedVerticals,
) {
  const { machine, print } = context;
  if (!(yield* isThere(folder))) {
    const why = `There is no folder ${folder} to take verticals from.`;
    if (restartsWorker) return yield* refuse(why);
    print(`  ${why}`);
    return undefined;
  }
  const { ran, answer } = yield* askVerticals(machine, folder);
  if (answer === undefined) {
    if (ran.exitCode !== 2) return yield* refuse(`The new version does not start:\n${lastWords(ran)}`);
    print("  This version cannot check them");
    return undefined;
  }
  for (const vertical of answer.verticals) {
    const problem = checkOneVertical(context, { folder, before, fresh }, vertical);
    if (problem !== undefined) return yield* problem;
  }
  const { workflows } = answer;
  const clash = clashOf(workflows ?? []);
  if (clash !== undefined && restartsWorker) return yield* refuse(clash);
  if (clash !== undefined) print(`  ${clash}`);
  return workflows;
});

export const warnOfMissingWorkflows = Effect.fnUntraced(function* (
  workers: ReadonlyArray<RunningWorker>,
  workflows: ReadonlyMap<string, ReadonlyArray<string> | undefined>,
  print: CommandContext["print"],
) {
  const planes = new Map(workers.map(({ plane }) => [plane.baseUrl, plane]));
  for (const plane of planes.values()) {
    const next = workers.filter((worker) => worker.plane.baseUrl === plane.baseUrl).map(({ verticals }) => workflows.get(verticals));
    if (next.includes(undefined)) continue;
    const diagnosis = yield* plane.ask(cp.admin.diagnoseSystem, {}).pipe(Effect.option);
    const inUse = Option.isSome(diagnosis) ? (diagnosis.value.value.workflowsInUse ?? []) : [];
    for (const { workflow, runs, workers: having } of inUse) {
      if (next.some((all) => all?.includes(workflow)) || having.some((id) => !workers.some(({ workerId }) => workerId === id))) continue;
      const need = runs === 1 ? ["needs", "it is"] : ["need", "they are"];
      print(`Warning: no worker will have ${workflow} after this, which ${counted(runs, "open run")} ${need[0]}. Name that version in previousWorkflows of its factory until ${need[1]} over.`);
    }
  }
});

const copyDatabase = ({ plane }: Running) =>
  Effect.map(plane.ask(cp.admin.backupDatabase, {}), ({ value: { localPath, r2Key } }) => localPath ?? r2Key ?? "the control plane's backups");

export const restartAllServices = Effect.fnUntraced(function* (
  parts: ReadonlyArray<Part>,
  { machine, print }: CommandContext,
  isBack: (part: Part) => void,
) {
  const manager = serviceManager(machine);
  if (manager === undefined) return;
  const again = Effect.fnUntraced(function* (part: Part) {
    print(`Restarting ${part.service.id}`);
    yield* bringUp(machine, manager, { service: part.service, running: part.running, version: part.next }, manager.restart(part.service.id));
    isBack(part);
  });
  const isPlane = ({ running }: Part) => running?.role === "control-plane";
  yield* Effect.forEach(parts.filter(isPlane), again);
  const answers = yield* Effect.forEach(parts.filter((part) => !isPlane(part)), (part) => Effect.result(again(part)), { concurrency: "unbounded" });
  const failures = answers.flatMap((answer) => (Result.isFailure(answer) ? [answer.failure.message] : []));
  if (failures.length > 0) return yield* refuse(failures.join("\n"));
});

export const describeFleets = Effect.fnUntraced(function* (parts: ReadonlyArray<Part>) {
  const planes = new Map(parts.flatMap(({ running }) => (running ? [[running.plane.baseUrl, running.plane] as const] : [])));
  const fleets = yield* Effect.forEach(planes.values(), (plane) => describeFleet(plane).pipe(Effect.catch(({ message }) => Effect.succeed([message]))));
  return fleets.flatMap((lines) => ["", ...lines]);
});

/** Verify target version can open every affected database and that services are reachable when patient. */
export const verifyUpdatePreflight = Effect.fnUntraced(function* (input: {
  readonly databases: ReadonlyArray<{ readonly id: string; readonly path: string }>;
  readonly restarts: ReadonlyArray<Part>;
  readonly unknown: ReadonlyArray<string>;
  readonly tables: number | undefined;
  readonly nextTables: number | undefined;
  readonly next: string;
  readonly isPatient: boolean;
  readonly dbTools: DatabaseTools;
  readonly print: CommandContext["print"];
}) {
  const { databases, restarts, unknown, tables, nextTables, next, isPatient, dbTools, print } = input;
  for (const { id, path } of databases) {
    const found = yield* dbTools.tablesOf(path);
    const has = found ?? (restarts.some(({ service }) => service.id === id) ? tables : undefined);
    if (!isTooOldFor(nextTables, has)) continue;
    const why = `${next} knows the tables of the database up to version ${nextTables}, and those that this one uses are of version ${has}, so its control plane would not start. Put back the copy of the database from before the update first: ${HOW_TO_RESTORE}`;
    if (found !== undefined) return yield* refuse(why);
    if (isPatient) return yield* refuse(`${why}\nTo restart it all the same: --now`);
    print(why);
  }
  if (isPatient) {
    for (const { service, runs } of restarts) {
      if (Result.isFailure(runs)) {
        return yield* refuse(`${service.id} cannot be asked what it holds: ${runs.failure.message} Put that right, or restart it all the same: --now`);
      }
    }
  }
  if (unknown.length > 0 && isTooOldFor(nextTables, tables)) {
    print(
      `Not checked, as nothing says what they run while they have no process: ${listed(unknown)}. A control plane among them does not start with ${next} until the copy of its database from before the update is back: ${HOW_TO_RESTORE}`,
    );
  }
});

/** Coordinates database snapshots before/during an update and formats rollback instructions. */
export const makeUpdateBackups = (input: {
  readonly context: CommandContext;
  readonly restarts: ReadonlyArray<Part>;
  readonly databases: ReadonlyArray<{ readonly id: string; readonly path: string }>;
  readonly tables: number | undefined;
  readonly nextTables: number | undefined;
  readonly next: string;
  readonly fromCommit: string;
  readonly isPatient: boolean;
  readonly dbTools: DatabaseTools;
}) => {
  const { context, restarts, databases, tables, nextTables, next, fromCommit, isPatient, dbTools } = input;
  const { machine, print } = context;
  const copies = new Map<string, string>();
  const changesTables = isTooOldFor(tables, nextTables);

  const noteCopy = (id: string, copy: string) => {
    copies.set(id, copy);
    print(`Copied the database to ${copy}`);
  };

  const copyRunningDatabases = Effect.gen(function* () {
    for (const { service, running, runs } of restarts) {
      if (running?.role !== "control-plane" || Result.isFailure(runs)) continue;
      if (changesTables && copies.has(service.id) && (yield* running.plane.ask(cp.admin.checkHealth, {})).value.version === next) continue;
      noteCopy(service.id, yield* copyDatabase(running));
    }
  });

  const unasked = [
    ...restarts.flatMap(({ service: { id, code }, runs }) =>
      code?.role === "control-plane" && Result.isFailure(runs)
        ? [{ id, path: databaseOf({ ...machine, checkout: code.folder }, code.settings) }]
        : [],
    ),
    ...(changesTables ? databases.filter(({ id }) => !restarts.some(({ service }) => service.id === id)) : []),
  ];

  const copyUnaskedDatabases = Effect.forEach(
    unasked,
    Effect.fnUntraced(function* ({ id, path }) {
      if (!(yield* isThere(path))) return print(`${id} has no database to copy: there is no ${path}`);
      if (isTooOldFor(tables, yield* dbTools.tablesOf(path))) return;
      const made = yield* Effect.result(dbTools.copyFile(path));
      if (Result.isSuccess(made)) return noteCopy(id, made.success);
      const why = `No copy of the database of ${id} was made: ${made.failure.message}`;
      return yield* isPatient ? refuse(`${why}\nPut that right, or go on without one: --now`) : Effect.sync(() => print(why));
    }),
  );

  const wayBack = (...more: ReadonlyArray<string>): ReadonlyArray<string> => {
    const cmd = ["To go back: pnpm factorify update --to", fromCommit.slice(0, 12), ...more].join(" ");
    if (copies.size === 0) return [cmd];
    if (changesTables) {
      return [
        cmd,
        "The older version cannot open the database once it has been used with this one, so put back the copy from before this update first.",
        `The copy: ${listed([...copies.values()])}. How: ${HOW_TO_RESTORE}`,
      ];
    }
    return [cmd, `That keeps the database as it is. The copy from before this update: ${listed([...copies.values()])}`];
  };

  return { changesTables, copyRunningDatabases, copyUnaskedDatabases, wayBack };
};

/** Roll back the git checkout if prepare failed before activating the new build. */
export const rollbackCheckout = (input: {
  readonly context: CommandContext;
  readonly isMoved: () => boolean;
  readonly undoDrain: Effect.Effect<void>;
  readonly changesTables: boolean;
  readonly databases: ReadonlyArray<{ readonly id: string; readonly path: string }>;
  readonly restarts: ReadonlyArray<Part>;
  readonly tables: number | undefined;
  readonly fromCommit: string;
  readonly version: string;
  readonly next: string;
  readonly cutOff: boolean;
  readonly dbTools: DatabaseTools;
  readonly wayBack: (...more: ReadonlyArray<string>) => ReadonlyArray<string>;
}) => {
  const { context, isMoved, undoDrain, changesTables, databases, restarts, tables, fromCommit, version, next, cutOff, dbTools, wayBack } = input;
  const { machine, print } = context;
  const namesOf = (services: ReadonlyArray<{ readonly id: string }>): string => listed(services.map(({ id }) => id));

  return Effect.gen(function* () {
    yield* undoDrain;
    if (!isMoved()) return print(AS_IT_WAS);
    const overtaken = changesTables
      ? yield* Effect.filter(databases, ({ path }) => Effect.map(dbTools.tablesOf(path), (has) => isTooOldFor(tables, has)))
      : [];
    if (overtaken.length > 0) {
      const why = `${namesOf(overtaken)} started with ${next} by itself and changed the tables of its database, so the checkout stays at that version.`;
      return print([`${why} To go on: pnpm factorify update`, ...wayBack()].join("\n"));
    }
    const early = yield* Effect.filter(restarts, (part) =>
      part.running === undefined || isCurrent(part)
        ? Effect.succeed(false)
        : Effect.match(signOf(part.running), { onSuccess: (sign) => sign?.version === next, onFailure: () => false }),
    );
    print(`Putting the checkout back to ${version}`);
    yield* moveTo(machine, fromCommit);
    yield* installPackages(machine).pipe(Effect.mapError(({ message }) => refuse(`The checkout is back, but its packages are not: ${message}`)));
    if (!cutOff) yield* markReady(machine);
    const message =
      early.length === 0
        ? AS_IT_WAS
        : [`The checkout is as it was, but ${namesOf(early.map(({ service }) => service))} started with ${next} by itself. To go on: pnpm factorify update`, ...wayBack()].join("\n");
    print(message);
  }).pipe(Effect.catch(({ message }) => Effect.sync(() => print(message))));
};
