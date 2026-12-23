/** `factorify update --all`: the same on every machine that config.toml lists, over ssh and one after the other. */
import { join } from "node:path";
import { counted } from "@factorify/application/control-plane/schemas";
import { atHome, CONTROL_PLANE_DEFAULTS, type FactorifyMachine, parseFactorifyConfigToml } from "@factorify/config";
import { Effect, FileSystem, Option, Schema } from "effect";
import type { CommandLine } from "../flags";
import { lastWords, type Machine, type Ran } from "../machine/machine";
import { type CommandContext, misuse, printed, refuse } from "./command";
import { table } from "./table";
import { CHANGED_VERTICALS, Check, checkOf, decodeCheck, hasVertical, look, shortName } from "./update-check";
import { askVerticals, readVerticals } from "./verticals";

/** It asks for no password that nobody is there to type, and notices when the other machine is gone. */
const SSH = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4"];

/** What a vertical has that belongs to one machine. */
const STAYS = ["node_modules", ".git", ".DS_Store", ".env", "runtime.env"].map((name) => `--exclude=${name}`);

const EXAMPLE = ["[[machines]]", 'name = "builder"', 'ssh = "me@builder"', 'folder = "~/factorify"', 'verticals = ["my-work"]'];

/** Every setting ends up on a command line, here or there, so it may hold nothing that a shell or ssh would read as something else. */
const wrongWith = ({ name, ssh, folder, verticals }: FactorifyMachine): string | undefined => {
  const has = (setting: string, takes: string) => `The machine "${name}" has ${setting}. ${takes}`;
  if (!/^[\w][\w.@:%-]*$/.test(ssh)) return has(`ssh = "${ssh}"`, "It takes a host, such as me@builder, and what else ssh needs goes in ~/.ssh/config.");
  if (!/^(~\/|\/)?[\w.][\w./-]*$/.test(folder)) return has(`folder = "${folder}"`, "It takes a path of letters, digits and . _ - /, which may start with ~/.");
  const odd = verticals.find((vertical) => !/^\w[\w.-]*$/.test(vertical));
  return odd === undefined ? undefined : has(`verticals = ["${odd}"]`, "They are names of folders in verticals/.");
};

const readMachines = Effect.fnUntraced(function* ({ machine, env }: CommandContext) {
  const fs = yield* FileSystem.FileSystem;
  const path = atHome(env["FACTORIFY_CONFIG_PATH"] || CONTROL_PLANE_DEFAULTS.configPath, machine.home);
  const text = yield* fs.readFileString(path).pipe(Effect.orElseSucceed(() => ""));
  const { machines } = yield* Effect.try({ try: () => parseFactorifyConfigToml(text), catch: (cause) => refuse(`${path} cannot be read: ${cause instanceof Error ? cause.message : String(cause)}`) });
  if (machines.length === 0) return yield* refuse([`${path} lists no machine to update. Add one like this:`, "", ...EXAMPLE.map((line) => `  ${line}`)].join("\n"));
  for (const other of machines) {
    const wrong = wrongWith(other);
    if (wrong !== undefined) return yield* refuse(wrong);
  }
  return machines.map((other) => ({ ...other, folder: other.folder.replace(/\/+$/, "") }));
});

/** Runs `factorify update` there, in a login shell, as only that has the PATH with Node on it. */
const updateThere = ({ run }: Machine, { ssh, folder }: FactorifyMachine, args: ReadonlyArray<string>, onLine?: (line: string) => void) =>
  run("ssh", [...SSH, ssh, `exec "$SHELL" -lc 'cd ${folder} && exec node --import tsx apps/cli/src/factorify-cli.ts ${["update", ...args].join(" ")}'`], { onLine });

/** ssh's own exit code, whatever ran there. */
const NOT_REACHED = 255;

const whyNot = (ran: Ran, { folder }: FactorifyMachine): string => {
  if (ran.exitCode === NOT_REACHED) return `It does not answer over ssh:\n${lastWords(ran)}`;
  if (ran.stderr.includes("Unknown factorify command")) {
    return `Its version has no factorify update yet. Type this there, once:\n  cd ${folder} && git pull --ff-only && corepack pnpm install --frozen-lockfile && pnpm factorify update`;
  }
  return `It cannot say what it runs:\n${lastWords(ran)}`;
};

const checkThere = Effect.fnUntraced(function* (machine: Machine, other: FactorifyMachine, to: ReadonlyArray<string>) {
  const ran = yield* updateThere(machine, other, ["--check", "--json", ...to]);
  const check = decodeCheck(ran.stdout.split("\n").at(-1) ?? "");
  return Option.isSome(check) ? check.value : yield* refuse(whyNot(ran, other));
});

/** Copies the verticals that differ there, and answers which did. Refuses when that would undo an edit. */
const sendVerticals = Effect.fnUntraced(function* ({ machine, print }: CommandContext, other: FactorifyMachine) {
  const { name, ssh, folder, verticals } = other;
  const rsync = Effect.fnUntraced(function* (vertical: string, ...options: ReadonlyArray<string>) {
    // Without the ~/, as a path that is not absolute starts at home there anyway.
    const [from, to] = [`${join(machine.checkout, "verticals", vertical)}/`, `${ssh}:${folder.replace(/^~\//, "")}/verticals/${vertical}/`];
    const ran = yield* machine.run("rsync", ["-a", "-c", ...options, "--out-format=%i|%n", ...STAYS, "-e", ["ssh", ...SSH].join(" "), from, to]);
    if (ran.exitCode !== 0) return yield* refuse(`Copying verticals/${vertical} failed:\n${lastWords(ran)}`);
    return ran.stdout.split("\n").flatMap((line) => /^[<>]f[^|]*\|(.+)$/.exec(line)?.[1] ?? []);
  });
  const differ: Array<{ readonly vertical: string; readonly files: number }> = [];
  const edited: Array<string> = [];
  for (const vertical of verticals) {
    const files = yield* rsync(vertical, "-n");
    if (files.length === 0) continue;
    // It passes over whatever is newer there.
    const older = new Set(yield* rsync(vertical, "-n", "--update"));
    edited.push(...files.filter((file) => !older.has(file)).map((file) => `  verticals/${vertical}/${file}`));
    differ.push({ vertical, files: files.length });
  }
  if (edited.length > 0) return yield* refuse(["These files were edited there after they were copied. Bring the changes here, or remove them there:", ...edited].join("\n"));
  if (differ.length === 0) return [];
  const names = differ.map(({ vertical }) => vertical);
  // First, as the update there may never begin, and once the files are the same nothing else tells that its services lack them.
  const noted = yield* machine.run("ssh", [...SSH, ssh, `mkdir -p ${folder}/.factorify && printf ',%s' ${names.join(",")} >> ${folder}/${CHANGED_VERTICALS}`]);
  if (noted.exitCode !== 0) return yield* refuse(`Nothing can be written in ${folder} there:\n${lastWords(noted)}`);
  for (const { vertical, files } of differ) {
    yield* rsync(vertical, "--update");
    print(`${name}: copied ${counted(files, "file")} of verticals/${vertical}`);
  }
  return names;
});

const updateOne = Effect.fnUntraced(function* (context: CommandContext, other: FactorifyMachine, to: ReadonlyArray<string>, options: ReadonlyArray<string>) {
  const { machine, print } = context;
  const { name } = other;
  const before = yield* checkThere(machine, other, to);
  if (before.changed.length > 0) return yield* refuse(`These files have changes there. Commit them or undo them first: ${before.changed.join(", ")}`);
  const sent = yield* sendVerticals(context, other);
  if (before.isCurrent && sent.length === 0) {
    print(`${name}: nothing is new`);
    return before;
  }
  const goesOn = `What was under way there goes on without this. See how it ended: pnpm factorify update --all --check`;
  const again = sent.length === 0 ? "" : ` verticals/${sent.join(" and verticals/")} was copied, and may not run yet. Do it again there: pnpm factorify update --verticals ${sent.join(",")}`;
  const args = [...to, ...options, ...(sent.length === 0 ? [] : ["--verticals", sent.join(",")])];
  const ran = yield* updateThere(machine, other, args, (line) => print(`${name}: ${line}`)).pipe(Effect.onInterrupt(() => Effect.sync(() => print(`${name}: ${goesOn}`))));
  if (ran.exitCode === NOT_REACHED) return yield* refuse(`The connection was lost. ${goesOn}${again}`);
  if (ran.exitCode !== 0) return yield* refuse(`The update failed there, as it says above.${again}`);
  return yield* checkThere(machine, other, to);
});

const Outcome = Schema.Struct({ name: Schema.String, check: Schema.optionalKey(Check), trouble: Schema.optionalKey(Schema.String) });
type Outcome = typeof Outcome.Type;
const encodeOutcomes = Schema.encodeSync(Schema.fromJsonString(Schema.Struct({ machines: Schema.Array(Outcome) })));

const servicesOf = ({ services }: Check): string =>
  services
    .map(({ id, version, isCurrent }) => `${shortName(id)}${isCurrent === undefined ? " (left alone)" : isCurrent ? "" : ` (${version ?? "cannot be asked"})`}`)
    .join(", ") || "none";

const rowOf = ({ name, check }: Outcome): ReadonlyArray<ReadonlyArray<string>> =>
  check === undefined
    ? []
    : [[name, check.version, check.behind > 0 ? `${check.newest}, ${counted(check.behind, "commit")} ahead` : check.version.startsWith(check.newest) ? "this one" : check.newest, check.pageBuilt ? "built" : "not built", servicesOf(check)]];

const outcomeOf = <R>(name: string, asked: Effect.Effect<Check, { readonly message: string }, R>): Effect.Effect<Outcome, never, R> =>
  Effect.match(asked, { onSuccess: (check) => ({ name, check }), onFailure: ({ message }) => ({ name, trouble: message }) });

export const updateAll = Effect.fnUntraced(function* (line: CommandLine, context: CommandContext) {
  const { machine, print } = context;
  const { values, switches } = line;
  const isLook = switches.has("check");
  for (const option of ["services", "verticals"]) {
    if (values.has(option)) return yield* misuse(`--${option} does not go with --all: ${option === "services" ? "each machine restarts its own" : "config.toml lists them for each machine"}`);
  }
  const commit = values.get("to");
  if (commit !== undefined && !/^\w[\w./-]*$/.test(commit)) return yield* misuse("--to takes a commit, a branch or a tag");
  const to = commit === undefined ? [] : ["--to", commit];
  const machines = yield* readMachines(context);

  if (!isLook && machines.some(({ verticals }) => verticals.length > 0)) {
    const loaded = readVerticals((yield* askVerticals(machine)).stdout) ?? [];
    for (const { name, verticals } of machines) {
      for (const vertical of verticals) {
        if (!(yield* hasVertical(machine, vertical))) {
          return yield* refuse(`There is no verticals/${vertical} in ${machine.checkout}, which is to be copied to ${name}.`);
        }
        const problems = loaded.find((one) => one.name === vertical)?.problems ?? [`  verticals/${vertical} does not load`];
        if (problems.length > 0) return yield* refuse(`verticals/${vertical} has a problem here, so it is copied nowhere:\n${problems.map((problem) => `  ${problem}`).join("\n")}`);
      }
    }
  }

  const here = yield* outcomeOf("this machine", Effect.map(look(context, line), (found) => checkOf(machine, found)));
  const others = yield* Effect.forEach(
    machines,
    Effect.fnUntraced(function* (other) {
      const outcome = yield* outcomeOf(other.name, isLook ? checkThere(machine, other, to) : updateOne(context, other, to, switches.has("now") ? ["--now"] : []));
      if (!isLook && outcome.trouble !== undefined) print(`${other.name}: ${outcome.trouble.replaceAll("\n", "\n    ")}`);
      return outcome;
    }),
    { concurrency: isLook ? "unbounded" : 1 },
  );
  const outcomes = [here, ...others];
  const isDone = others.every(({ check }) => check?.isCurrent === true);
  if (switches.has("json")) return printed(encodeOutcomes({ machines: outcomes }), isDone ? 0 : 1);
  const troubles = outcomes.flatMap(({ name, trouble }) => (trouble === undefined ? [] : [`!!  ${name}: ${trouble.replaceAll("\n", "\n    ")}`]));
  return printed(
    [
      ...table([["Machine", "Version", "Newest", "Page", "Services"], ...outcomes.flatMap(rowOf)]),
      ...(troubles.length === 0 ? [] : ["", ...troubles]),
      ...(isLook && others.some(({ check }) => check?.isCurrent === false) ? ["", "To update them: pnpm factorify update --all"] : []),
      ...(here.check?.isCurrent === false ? ["", "To update this machine: pnpm factorify update"] : []),
    ].join("\n"),
    isDone ? 0 : 1,
  );
});
