/** `factorify update` on this machine: the checkout and the services that run from it, brought to another version. */
import { counted, listed } from "@factorify/application/control-plane/schemas";
import { Effect } from "effect";
import type { CommandLine } from "../flags";
import { buildPage, installPackages, markReady, moveTo, tablesAt, usePage } from "../machine/checkout";
import { makeDrain, untilIdle } from "../machine/running";
import { type CommandContext, printed, refuse } from "./command";
import { forgetVerticals, isCurrent, look, namesIn, noteVerticals } from "./update-check";
import {
  compareVerticals,
  databaseTools,
  describeFleets,
  makeUpdateBackups,
  restartAllServices,
  rollbackCheckout,
  type TriedVerticals,
  verifyUpdatePreflight,
  warnOfMissingWorkflows,
  whyNoneRestarted,
} from "./update-here-ops";
import { askVerticals, ownVerticals } from "./verticals";

const summaryHeadline = (isNew: boolean, restartsCount: number, next: string): string => {
  if (isNew) return `Updated to ${next}.`;
  if (restartsCount > 0) return `Restarted with ${next}.`;
  return "Built the workbench's page.";
};

export const updateHere = Effect.fnUntraced(function* (line: CommandLine, context: CommandContext) {
  const { machine, print } = context;
  const isPatient = !line.switches.has("now");
  yield* noteVerticals(machine, namesIn(line.values.get("verticals")));
  const own = ownVerticals(machine);
  const { target, version, next, changed, cutOff, pageBuilt, fresh, parts, folders, pages: [page = own, ...unshown], stopped, others, databases, unknown } = yield* look(context, line);
  if (changed.length > 0) {
    return yield* refuse(`These files in ${machine.checkout} have changes, which an update would lose. Commit them or undo them first:\n${changed.map((file) => `  ${file}`).join("\n")}`);
  }
  const isNew = target.commit !== target.from;
  const restarts = line.values.has("services") || fresh.length > 0 || cutOff ? parts : parts.filter((part) => !isCurrent(part));
  if (!isNew && pageBuilt && restarts.length === 0) {
    if (fresh.length > 0) yield* compareVerticals(context, { folder: own, before: (yield* askVerticals(machine, own)).answer?.verticals, fresh, restartsWorker: false });
    yield* forgetVerticals(machine);
    return printed([`Nothing is new: this is ${version}.`, ...(yield* describeFleets(parts))].join("\n"));
  }

  const [tables, nextTables] = yield* Effect.all([tablesAt(machine, target.from), tablesAt(machine, target.commit)]);
  const dbTools = yield* databaseTools;
  yield* verifyUpdatePreflight({ databases, restarts, unknown, tables, nextTables, next, isPatient, dbTools, print });

  if (cutOff) print("The last update was cut off, so this one finishes it.");
  if (isNew) print(`From ${version} to ${next}${target.behind > 0 ? `: ${counted(target.behind, "commit")} from ${target.name}` : ""}.`);
  if (restarts.length > 0) print(`Services to restart: ${listed(restarts.map(({ service }) => service.id))}.`);
  for (const { id, why } of others) print(`Left alone: ${id}, which ${why}.`);

  const workers = restarts.flatMap(({ running }) => (running?.role === "worker" ? [running] : []));
  const draining = makeDrain(print);
  const backups = makeUpdateBackups({ context, restarts, databases, tables, nextTables, next, fromCommit: target.from, isPatient, dbTools });

  const ours = workers.filter(({ folder }) => folder === machine.checkout);
  const tried = yield* Effect.forEach(new Set(fresh.length > 0 ? [own, ...folders] : folders), (folder) =>
    Effect.map(
      askVerticals(machine, folder),
      ({ answer }): TriedVerticals => ({
        folder,
        before: answer?.verticals,
        fresh: folder === own ? fresh : [],
        restartsWorker: ours.some(({ verticals }) => verticals === folder),
      }),
    ),
  );

  let isMoved = false;
  const prepare = Effect.gen(function* () {
    yield* backups.copyUnaskedDatabases;
    if (backups.changesTables) yield* backups.copyRunningDatabases;
    isMoved = isNew;
    if (isNew) yield* moveTo(machine, target.commit);
    print("Installing the packages");
    yield* installPackages(machine);
    yield* buildPage(context, page);
    for (const folder of unshown) print(`  It goes without those in ${folder}: a checkout has one page, and another control plane takes its verticals from there`);
    const workflows = new Map<string, ReadonlyArray<string> | undefined>();
    for (const one of tried) {
      print(`Checking the verticals${one.folder === own ? "" : ` in ${one.folder}`}`);
      workflows.set(one.folder, yield* compareVerticals(context, one));
    }
    yield* warnOfMissingWorkflows(ours, workflows, print);
    if (isPatient && workers.length > 0) {
      print(`Letting ${listed(workers.map(({ workerId }) => workerId))} finish what ${workers.length === 1 ? "it holds" : "they hold"}. Ctrl-C ends the update instead, and --now would not wait.`);
      yield* Effect.forEach(workers, draining.begin);
      yield* untilIdle(workers, context);
    }
    yield* backups.copyRunningDatabases;
  });

  const putBack = rollbackCheckout({
    context,
    isMoved: () => isMoved,
    undoDrain: draining.undo,
    changesTables: backups.changesTables,
    databases,
    restarts,
    tables,
    fromCommit: target.from,
    version,
    next,
    cutOff,
    dbTools,
    wayBack: backups.wayBack,
  });

  yield* Effect.uninterruptibleMask((restore) =>
    restore(prepare).pipe(Effect.andThen(usePage(machine)), Effect.andThen(markReady(machine)), Effect.onError(() => putBack)),
  );

  yield* restartAllServices(restarts, context, ({ running }) => running?.role === "worker" && draining.wasRestarted(running)).pipe(
    Effect.onError(() => draining.undo),
    Effect.onInterrupt(() =>
      Effect.sync(() =>
        print(
          ["Stopped while the services were restarting, so some may still run the version before. To go on: pnpm factorify update", ...(isNew ? backups.wayBack("--now") : [])].join("\n"),
        ),
      ),
    ),
    Effect.mapError(({ message }) => refuse(isNew ? [message, "", ...backups.wayBack("--now")].join("\n") : message)),
  );
  yield* forgetVerticals(machine);

  return printed(
    [
      summaryHeadline(isNew, restarts.length, next),
      ...(restarts.length === 0 && isNew ? [`Nothing was restarted, as ${whyNoneRestarted(parts, stopped)}.`] : []),
      ...(yield* describeFleets(parts)),
      ...(isNew ? ["", ...backups.wayBack()] : []),
    ].join("\n"),
  );
});
