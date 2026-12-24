/** What an update goes by: which version there is, which one it goes to, and what each service here runs. Asking changes nothing. */
import { join } from "node:path";
import { counted, listed } from "@factorify/application/control-plane/schemas";
import { codeVersion, versionAt } from "@factorify/config";
import { Effect, Result, Schema } from "effect";
import type { CommandLine } from "../flags";
import { findTarget, isPageBuilt, packageAt, readCheckout, wasCutOff } from "../machine/checkout";
import { isThere, readText, removeFile, writeFile } from "../machine/files";
import type { Machine } from "../machine/machine";
import { verticalsOf } from "../machine/processes";
import { type Running, runningOf, signOf } from "../machine/running";
import { findServices, type KnownService } from "../machine/services";
import { type CommandContext, type CommandFailure, refuse } from "./command";
import { databaseOf } from "./install";
import { table } from "./table";

/** A service that an update restarts. */
export interface Part {
  readonly service: KnownService;
  /** What it is. Undefined for a program that is not known to be Factorify, restarted because somebody named it. */
  readonly running: Running | undefined;
  /** The version that it runs, or why that cannot be told. */
  readonly runs: Result.Result<string | undefined, CommandFailure>;
  /** The version that it runs once it was restarted. */
  readonly next: string;
}

/** A service as somebody types it: `worker` for com.factorify.worker and for factorify-worker.service. */
export const shortName = (id: string): string => id.replace(/\.service$/, "").replace(/^com\.factorify\.|^factorify-/, "");

export const namesIn = (text: string | undefined): ReadonlyArray<string> => (text ?? "").split(",").map((name) => name.trim()).filter((name) => name !== "");

export const isCurrent = ({ runs, next }: Part): boolean => Result.isSuccess(runs) && runs.success === next;

/** In a checkout: keeps which verticals were changed since the services were started, as no version tells that. Git ignores it. */
export const CHANGED_VERTICALS = ".factorify/changed-verticals";
const noteIn = (machine: Machine): string => join(machine.checkout, CHANGED_VERTICALS);

export const hasVertical = ({ checkout }: Machine, name: string) => isThere(join(checkout, "verticals", name));

const readNote = Effect.fnUntraced(function* (machine: Machine) {
  const names = namesIn(yield* readText(noteIn(machine)));
  // One that is gone has nothing to load.
  return yield* Effect.filter(names, (name) => hasVertical(machine, name));
});

/** Remembers that these verticals were changed, until the services were restarted. */
export const noteVerticals = Effect.fnUntraced(function* (machine: Machine, names: ReadonlyArray<string>) {
  for (const name of names) {
    // Anything else would be a path.
    if (!/^\w[\w.-]*$/.test(name) || !(yield* hasVertical(machine, name))) return yield* refuse(`There is no verticals/${name} in ${machine.checkout}.`);
  }
  const all = new Set([...(yield* readNote(machine)), ...names]);
  if (all.size === 0) return;
  yield* writeFile(noteIn(machine), [...all].join(","));
});

export const forgetVerticals = (machine: Machine) => Effect.ignore(removeFile(noteIn(machine)));

const whyLeft = (machine: Machine, { pid, code }: KnownService): string => {
  if (pid === undefined) return "does not run";
  if (code === undefined) return "runs nothing that is known to be Factorify";
  return code.folder === machine.checkout ? "was not asked for" : `runs from ${code.folder}`;
};

/** Everything that an update goes by, from git, the services and their control planes. */
export const look = Effect.fnUntraced(function* (context: CommandContext, { values }: CommandLine) {
  const { machine } = context;
  const { changed } = yield* readCheckout(machine);
  const target = yield* findTarget(machine, values.get("to"));
  const next = versionAt(target.commit, yield* packageAt(machine, target.commit));

  const services = yield* findServices(machine);
  const typed = namesIn(values.get("services"));
  const unknown = typed.find((name) => !services.some(({ id }) => id === name || shortName(id) === name));
  if (unknown !== undefined) {
    const names = services.map(({ id }) => shortName(id));
    return yield* refuse(`There is no service "${unknown}" here. ${names.length === 0 ? "There is none of Factorify's." : `There are: ${listed(names)}.`}`);
  }
  const isPart = ({ id, pid, code }: KnownService) =>
    typed.length === 0 ? pid !== undefined && code?.folder === machine.checkout : typed.includes(id) || typed.includes(shortName(id));

  const running = yield* runningOf(services, context);
  const fromHere = running.filter(({ folder }) => folder === machine.checkout);
  const parts = yield* Effect.forEach(
    services.filter(isPart),
    Effect.fnUntraced(function* (service) {
      const one = running.find(({ id }) => id === service.id);
      const runs = yield* Effect.result(
        one === undefined
          ? Effect.succeed(undefined)
          : Effect.flatMap(signOf(one), (sign) =>
              sign === undefined ? Effect.fail(refuse(`${one.plane.baseUrl} has no worker "${one.role === "worker" ? one.workerId : one.id}".`)) : Effect.succeed(sign.version),
            ),
      );
      return { service, running: one, runs, next: one === undefined || one.folder === machine.checkout ? next : codeVersion(one.folder) } satisfies Part;
    }),
    { concurrency: "unbounded" },
  );
  const cutOff = yield* wasCutOff(machine);
  /** Where what this shell starts would take its verticals from. */
  const shells = verticalsOf(machine.checkout, context.env);
  const planes = fromHere.filter(({ role }) => role === "control-plane");
  const up = planes.filter(({ id }) => services.some((service) => service.id === id && service.pid !== undefined));
  return {
    target,
    version: codeVersion(machine.checkout),
    next,
    changed,
    /** The last update did not get as far as to have the packages and the page of the version that is here. */
    cutOff,
    pageBuilt: !cutOff && (yield* isPageBuilt(machine)),
    /** Verticals that were changed since the services were started. */
    fresh: yield* readNote(machine),
    parts,
    /** Where the services of this checkout take their verticals from, also those that are stopped. Without any, where what this shell starts would. */
    folders: [...new Set(fromHere.length === 0 ? [shells] : fromHere.map(({ verticals }) => verticals))],
    /** Where the control planes of this checkout take theirs from, those that run first: the page that they show is built with the review pages there. */
    pages: [...new Set(planes.length === 0 ? [shells] : [...up, ...planes].map(({ verticals }) => verticals))],
    /** Services of this checkout that have no process now. */
    stopped: services.flatMap(({ id, pid, code }) => (pid === undefined && code?.folder === machine.checkout ? [id] : [])),
    /** Where each control plane of this checkout keeps its database, whether it has a process now or not. */
    databases: services.flatMap(({ id, code }) => (code?.role === "control-plane" && code.folder === machine.checkout ? [{ id, path: databaseOf(machine, code.settings) }] : [])),
    /** Services of which nothing says what they run, as they have no process that could be asked. */
    unknown: services.flatMap(({ id, pid, code }) => (pid === undefined && code === undefined ? [id] : [])),
    others: services.filter((service) => !isPart(service)).map((service) => ({ id: service.id, why: whyLeft(machine, service) })),
  };
});
type Found = Effect.Success<ReturnType<typeof look>>;

/** What `factorify update --check --json` prints. */
export const Check = Schema.Struct({
  host: Schema.String,
  version: Schema.String,
  /** The version that an update goes to. */
  newest: Schema.String,
  /** How many commits the checkout lacks. */
  behind: Schema.Number,
  /** Tracked files with changes, because of which an update refuses. */
  changed: Schema.Array(Schema.String),
  pageBuilt: Schema.Boolean,
  /** Verticals that were changed since the services were started. */
  changedVerticals: Schema.Array(Schema.String),
  services: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      version: Schema.optionalKey(Schema.String),
      isCurrent: Schema.optionalKey(Schema.Boolean),
      /** Why its version cannot be told, or why an update leaves it alone. */
      note: Schema.optionalKey(Schema.String),
    }),
  ),
  /** Whether there is nothing to update. */
  isCurrent: Schema.Boolean,
});
export type Check = typeof Check.Type;

const CheckText = Schema.fromJsonString(Check);
export const encodeCheck = Schema.encodeSync(CheckText);
export const decodeCheck = Schema.decodeOption(CheckText);

export const checkOf = ({ host }: Machine, { target, version, next, changed, pageBuilt, fresh, parts, others }: Found): Check => ({
  host: host.split(".")[0] ?? host,
  version,
  newest: next,
  behind: target.behind,
  changed,
  pageBuilt,
  changedVerticals: fresh,
  services: [
    ...parts.map((part) => ({
      id: part.service.id,
      isCurrent: isCurrent(part),
      ...Result.match(part.runs, { onSuccess: (runs) => ({ version: runs ?? "unknown version" }), onFailure: ({ message }) => ({ note: message }) }),
    })),
    ...others.map(({ id, why }) => ({ id, note: `left alone: it ${why}` })),
  ],
  isCurrent: target.commit === target.from && pageBuilt && fresh.length === 0 && parts.every(isCurrent),
});

/** `name` is what is followed, such as `origin/main`. */
export const describeCheck = (check: Check, name: string): string => {
  const { version, newest, behind, changed, pageBuilt, changedVerticals, services } = check;
  const where = behind > 0 ? `, ${counted(behind, "commit")} behind ${name}, which is at ${newest}.` : version.startsWith(newest) ? `. Nothing is newer on ${name}.` : `. ${name} is ${newest}.`;
  return [
    `This checkout is at ${version}${where}`,
    ...(changed.length === 0 ? [] : [`These files have changes, so an update would refuse: ${listed(changed, 10)}`]),
    `The workbench's page is ${pageBuilt ? "" : "not "}built.`,
    ...changedVerticals.map((vertical) => `verticals/${vertical} was changed, and the services were not restarted since.`),
    "",
    ...(services.length === 0 ? ["No service of Factorify was found here."] : ["Services", ...table(services.map((one) => [one.id, one.version ?? one.note ?? ""]))]),
    ...(check.isCurrent ? [] : ["", "To update: pnpm factorify update"]),
  ].join("\n");
};
