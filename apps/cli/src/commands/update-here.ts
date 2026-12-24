/** `factorify update` on this machine: the checkout and the services that run from it, brought to another version. */
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { counted, listed } from "@factorify/application/control-plane/schemas";
import { Effect, Option, Result } from "effect";
import type { CommandLine } from "../flags";
import { buildPage, installPackages, markReady, moveTo, tablesAt, usePage } from "../machine/checkout";
import { lastWords } from "../machine/machine";
import { bringUp, makeDrain, type Running, type RunningWorker, signOf, untilIdle } from "../machine/running";
import { serviceManager } from "../machine/services";
import { type CommandContext, printed, refuse } from "./command";
import { describeFleet } from "./status";
import { forgetVerticals, isCurrent, look, namesIn, noteVerticals, type Part } from "./update-check";
import { askVerticals, clashOf, type Vertical } from "./verticals";

/**
 * Refuses when a vertical lost something since `before`, when one of `fresh`, which were just changed, has any problem, or
 * when a worker that is to be restarted would not start. Answers with the workflows that a worker has now, unless this
 * version does not say.
 */
const compareVerticals = Effect.fnUntraced(function* ({ machine, print }: CommandContext, before: ReadonlyArray<Vertical> | undefined, fresh: ReadonlyArray<string>, restartsWorker: boolean) {
  const { ran, answer } = yield* askVerticals(machine);
  if (answer === undefined) {
    if (ran.exitCode !== 2) return yield* refuse(`The new version does not start:\n${lastWords(ran)}`);
    print("  This version cannot check them");
    return undefined;
  }
  for (const { name, holds, problems, hints = [] } of answer.verticals) {
    const earlier = before?.find((vertical) => vertical.name === name);
    const lost = earlier === undefined ? (holds.length === 0 ? ["anything"] : []) : earlier.holds.filter((item) => !holds.includes(item));
    const words = problems.map((problem) => `  ${problem}`).join("\n");
    if (lost.length > 0) return yield* refuse(`The new version does not take ${listed(lost, 8)} of verticals/${name}:\n${words}`);
    if (fresh.includes(name) && problems.length > 0) return yield* refuse(`verticals/${name} has a problem:\n${words}`);
    if (problems.length > 0) print(words);
    for (const hint of hints) print(`  ${hint}`);
  }
  const { workflows } = answer;
  const clash = clashOf(workflows ?? []);
  if (clash !== undefined && restartsWorker) return yield* refuse(clash);
  if (clash !== undefined) print(`  ${clash}`);
  return workflows;
});

/** Says which workflow versions the runs that are not over need, and no worker will have once these are restarted with `workflows`. */
const warnOfMissing = Effect.fnUntraced(function* (workers: ReadonlyArray<RunningWorker>, workflows: ReadonlyArray<string>, print: CommandContext["print"]) {
  const planes = new Map(workers.map(({ plane }) => [plane.baseUrl, plane]));
  for (const plane of planes.values()) {
    // What a control plane does not say, or cannot say now, holds up no update.
    const diagnosis = yield* plane.ask(cp.admin.diagnoseSystem, {}).pipe(Effect.option);
    const inUse = Option.isSome(diagnosis) ? (diagnosis.value.value.workflowsInUse ?? []) : [];
    for (const { workflow, runs, workers: having } of inUse) {
      if (workflows.includes(workflow) || having.some((id) => !workers.some(({ workerId }) => workerId === id))) continue;
      const need = runs === 1 ? ["needs", "it is"] : ["need", "they are"];
      print(`Warning: no worker will have ${workflow} after this, which ${counted(runs, "open run")} ${need[0]}. Name that version in previousWorkflows of its factory until ${need[1]} over.`);
    }
  }
});

/** Has a control plane copy its database, and answers where the copy is. */
const copyDatabase = ({ plane }: Running) =>
  Effect.map(plane.ask(cp.admin.backupDatabase, {}), ({ value: { localPath, r2Key } }) => localPath ?? r2Key ?? "the control plane's backups");

/** Restarts these services: control planes first, as the workers ask them for work, and then all others at once. */
const restartAll = Effect.fnUntraced(function* (parts: ReadonlyArray<Part>, { machine, print }: CommandContext, isBack: (part: Part) => void) {
  const manager = serviceManager(machine);
  if (manager === undefined) return;
  const again = Effect.fnUntraced(function* (part: Part) {
    print(`Restarting ${part.service.id}`);
    yield* bringUp(machine, manager, part.service, part.running, part.next, manager.restart(part.service.id));
    isBack(part);
  });
  const isPlane = ({ running }: Part) => running?.role === "control-plane";
  yield* Effect.forEach(parts.filter(isPlane), again);
  const answers = yield* Effect.forEach(parts.filter((part) => !isPlane(part)), (part) => Effect.result(again(part)), { concurrency: "unbounded" });
  const failures = answers.flatMap((answer) => (Result.isFailure(answer) ? [answer.failure.message] : []));
  if (failures.length > 0) return yield* refuse(failures.join("\n"));
});

/** Every control plane that these services have to do with, and its workers on all machines, each with its version. */
const describeFleets = Effect.fnUntraced(function* (parts: ReadonlyArray<Part>) {
  const planes = new Map(parts.flatMap(({ running }) => (running ? [[running.plane.baseUrl, running.plane] as const] : [])));
  const fleets = yield* Effect.forEach(planes.values(), (plane) => describeFleet(plane).pipe(Effect.catch(({ message }) => Effect.succeed([message]))));
  return fleets.flatMap((lines) => ["", ...lines]);
});

const HOW_TO_RESTORE = "docs/ARCHITECTURE.md#going-back-after-an-update";

/** Whether a version refuses a database that a newer one has used. One from before the tables had a number refuses none. */
const isTooOldFor = (older: number | undefined, newer: number | undefined): boolean => older !== undefined && newer !== undefined && older < newer;

export const updateHere = Effect.fnUntraced(function* (line: CommandLine, context: CommandContext) {
  const { machine, print } = context;
  const isPatient = !line.switches.has("now");
  yield* noteVerticals(machine, namesIn(line.values.get("verticals")));
  const { target, version, next, changed, cutOff, pageBuilt, fresh, parts, others, databases, unknown } = yield* look(context, line);
  if (changed.length > 0) {
    return yield* refuse(`These files in ${machine.checkout} have changes, which an update would lose. Commit them or undo them first:\n${changed.map((file) => `  ${file}`).join("\n")}`);
  }
  const isNew = target.commit !== target.from;
  // After one that was cut off, a service may have started with the new code and the packages from before.
  const restarts = line.values.has("services") || fresh.length > 0 || cutOff ? parts : parts.filter((part) => !isCurrent(part));
  if (!isNew && pageBuilt && restarts.length === 0) {
    // The code is what it was, so whatever else does not load did not load before either.
    if (fresh.length > 0) yield* compareVerticals(context, (yield* askVerticals(machine)).answer?.verticals, fresh, false);
    yield* forgetVerticals(machine);
    return printed([`Nothing is new: this is ${version}.`, ...(yield* describeFleets(parts))].join("\n"));
  }
  const [tables, nextTables] = yield* Effect.all([tablesAt(machine, target.from), tablesAt(machine, target.commit)]);
  // Loaded while the code is still that of this version. After an update that was cut off it may lack a package, which this one installs.
  const tablesOf = yield* Effect.tryPromise(() => import("@factorify/application/control-plane")).pipe(
    Effect.match({ onSuccess: (loaded) => loaded.tablesOf, onFailure: () => () => Effect.succeed(undefined) }),
  );
  for (const { id, path } of databases) {
    const found = yield* tablesOf(path);
    // One that cannot be read has the tables of the version that uses it.
    const has = found ?? (restarts.some(({ service }) => service.id === id) ? tables : undefined);
    if (!isTooOldFor(nextTables, has)) continue;
    const why = `${next} knows the tables of the database up to version ${nextTables}, and those that this one uses are of version ${has}, so its control plane would not start. Put back the copy of the database from before the update first: ${HOW_TO_RESTORE}`;
    if (found !== undefined) return yield* refuse(why);
    if (isPatient) return yield* refuse(`${why}\nTo restart it all the same: --now`);
    print(why);
  }
  if (isPatient) {
    for (const { service, runs } of restarts) {
      if (Result.isFailure(runs)) return yield* refuse(`${service.id} cannot be asked what it holds: ${runs.failure.message} Put that right, or restart it all the same: --now`);
    }
  }
  if (unknown.length > 0 && isTooOldFor(nextTables, tables)) {
    print(
      `Not checked, as nothing says what they run while they have no process: ${listed(unknown)}. A control plane among them does not start with ${next} until the copy of its database from before the update is back: ${HOW_TO_RESTORE}`,
    );
  }
  if (cutOff) print("The last update was cut off, so this one finishes it.");
  if (isNew) print(`From ${version} to ${next}${target.behind > 0 ? `: ${counted(target.behind, "commit")} from ${target.name}` : ""}.`);
  if (restarts.length > 0) print(`Services to restart: ${listed(restarts.map(({ service }) => service.id))}.`);
  for (const { id, why } of others) print(`Left alone: ${id}, which ${why}.`);

  const workers = restarts.flatMap(({ running }) => (running?.role === "worker" ? [running] : []));
  const draining = makeDrain(print);
  const copies = new Map<Part, string>();
  const changesTables = isTooOldFor(tables, nextTables);
  const copyDatabases = Effect.gen(function* () {
    for (const part of restarts) {
      const { running, runs } = part;
      if (running?.role !== "control-plane") continue;
      if (Result.isFailure(runs)) {
        print(`No copy of the database was made: ${runs.failure.message}`);
        continue;
      }
      // One that went down meanwhile came back as the new version, which changed the tables. The copy from before that stays the one to go back to.
      if (changesTables && copies.has(part) && (yield* running.plane.ask(cp.admin.checkHealth, {})).value.version === next) continue;
      const copy = yield* copyDatabase(running);
      copies.set(part, copy);
      print(`Copied the database to ${copy}`);
    }
  });
  const wayBack = (...more: ReadonlyArray<string>): ReadonlyArray<string> => [
    ["To go back: pnpm factorify update --to", target.from.slice(0, 12), ...more].join(" "),
    ...(copies.size === 0
      ? []
      : changesTables
        ? [
            "The older version cannot open the database once it has been used with this one, so put back the copy from before this update first.",
            `The copy: ${listed([...copies.values()])}. How: ${HOW_TO_RESTORE}`,
          ]
        : [`That keeps the database as it is. The copy from before this update: ${listed([...copies.values()])}`]),
  ];
  const before = (yield* askVerticals(machine)).answer?.verticals;
  const prepare = Effect.gen(function* () {
    // From then on a control plane that starts again by itself has the new code, and the workers may take hours to finish.
    if (changesTables) yield* copyDatabases;
    if (isNew) yield* moveTo(machine, target.commit);
    print("Installing the packages");
    yield* installPackages(machine);
    print("Building the workbench's page");
    yield* buildPage(machine);
    print("Checking the verticals");
    const workflows = yield* compareVerticals(context, before, fresh, workers.length > 0);
    if (workflows !== undefined) yield* warnOfMissing(workers, workflows, print);
    if (isPatient && workers.length > 0) {
      print(`Letting ${listed(workers.map(({ workerId }) => workerId))} finish what ${workers.length === 1 ? "it holds" : "they hold"}. Ctrl-C ends the update instead, and --now would not wait.`);
      yield* Effect.forEach(workers, draining.begin);
      yield* untilIdle(workers, context);
    }
    yield* copyDatabases;
  });
  const namesOf = (services: ReadonlyArray<{ readonly id: string }>): string => listed(services.map(({ id }) => id));
  const putBack = Effect.gen(function* () {
    yield* draining.undo;
    if (!isNew) return print("Everything is as it was, and nothing was restarted.");
    const overtaken = changesTables ? yield* Effect.filter(databases, ({ path }) => Effect.map(tablesOf(path), (has) => isTooOldFor(tables, has))) : [];
    if (overtaken.length > 0) {
      const why = `${namesOf(overtaken)} started with ${next} by itself and changed the tables of its database, so the checkout stays at that version.`;
      return print([`${why} To go on: pnpm factorify update`, ...wayBack()].join("\n"));
    }
    const early = yield* Effect.filter(restarts, (part) =>
      part.running === undefined || isCurrent(part) ? Effect.succeed(false) : Effect.match(signOf(part.running), { onSuccess: (sign) => sign?.version === next, onFailure: () => false }),
    );
    print(`Putting the checkout back to ${version}`);
    yield* moveTo(machine, target.from);
    yield* installPackages(machine).pipe(Effect.mapError(({ message }) => refuse(`The checkout is back, but its packages are not: ${message}`)));
    if (!cutOff) yield* markReady(machine);
    print(
      early.length === 0
        ? "Everything is as it was, and nothing was restarted."
        : [`The checkout is as it was, but ${namesOf(early.map(({ service }) => service))} started with ${next} by itself. To go on: pnpm factorify update`, ...wayBack()].join("\n"),
    );
  }).pipe(Effect.catch(({ message }) => Effect.sync(() => print(message))));
  // Until the new page is shown the update has changed nothing for anybody, so a failure or Ctrl-C takes everything back.
  yield* Effect.uninterruptibleMask((restore) => restore(prepare).pipe(Effect.andThen(usePage(machine)), Effect.andThen(markReady(machine)), Effect.onError(() => putBack)));

  yield* restartAll(restarts, context, ({ running }) => running?.role === "worker" && draining.wasRestarted(running)).pipe(
    Effect.onError(() => draining.undo),
    Effect.onInterrupt(() =>
      Effect.sync(() =>
        print(
          ["Stopped while the services were restarting, so some may still run the version before. To go on: pnpm factorify update", ...(isNew ? wayBack("--now") : [])].join("\n"),
        ),
      ),
    ),
    Effect.mapError(({ message }) => refuse(isNew ? [message, "", ...wayBack("--now")].join("\n") : message)),
  );
  yield* forgetVerticals(machine);
  return printed(
    [
      isNew ? `Updated to ${next}.` : restarts.length > 0 ? `Restarted with ${next}.` : "Built the workbench's page.",
      ...(restarts.length === 0 && isNew ? ["Nothing was restarted, as no service here runs from this checkout."] : []),
      ...(yield* describeFleets(parts)),
      ...(isNew ? ["", ...wayBack()] : []),
    ].join("\n"),
  );
});
