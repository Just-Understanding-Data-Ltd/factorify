import { resolve } from "node:path";
import { NodeFileSystem } from "@effect/platform-node";
import { codeVersion } from "@factorify/config";
import { Effect, FileSystem, Option, Schema } from "effect";
import {
  controlPlaneContracts as cp,
  type ControlPlaneFetch,
  type UseCaseContract,
} from "@factorify/application/control-plane/catalog";
import { cancel } from "./commands/cancel";
import { type Command, type CommandResult, printed, runCommand } from "./commands/command";
import { cpCall, cpList, relay } from "./commands/cp";
import { diagnose } from "./commands/diagnose";
import { install, uninstall } from "./commands/install";
import { approve, reject, review, sendBack } from "./commands/review";
import { status } from "./commands/status";
import { update } from "./commands/update";
import { verticals } from "./commands/verticals";
import { watch } from "./commands/watch";
import { makeControlPlane, planeAddress } from "./control-plane";
import { type Machine, thisMachine } from "./machine/machine";
import { runWithGpu } from "./with-gpu";
import { runWorkerCommand } from "./worker-start";

/** The commands by what is typed, one word or two. */
const COMMANDS: ReadonlyMap<string, Command> = new Map([
  ["status", status],
  ["diagnose", diagnose],
  ["review", review],
  ["approve", approve],
  ["reject", reject],
  ["send-back", sendBack],
  ["cancel", cancel],
  ["watch", watch],
  ["verticals", verticals],
  ["install", install],
  ["update", update],
  ["uninstall", uninstall],
  ["cp list", cpList],
  ["cp", cpCall],
]);

interface FactorifyCliOptions {
  readonly baseUrl?: string;
  readonly bearerToken?: string;
  readonly operatorToken?: string;
  readonly fetchImpl?: ControlPlaneFetch;
  /** The settings, instead of this process's own. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** The machine that is installed on and updated, instead of this one. */
  readonly machine?: Machine;
  /** Where a command that keeps running prints as it goes. */
  readonly print?: (line: string) => void;
  /** Ends a command that keeps running. */
  readonly stop?: AbortSignal;
}

/** Reads `--name value` or `--name=value`. */
const getFlag = (args: ReadonlyArray<string>, name: string): string | undefined => {
  const inline = args.find((a) => a.startsWith(`${name}=`));
  if (inline !== undefined) {
    const val = inline.slice(name.length + 1);
    return val.length > 0 ? val : undefined;
  }
  const idx = args.indexOf(name);
  if (idx < 0 || idx + 1 >= args.length) return undefined;
  const val = args[idx + 1];
  return val && !val.startsWith("--") ? val : undefined;
};

/** The command line is wrong, so nothing was tried. */
const misused = (why: string): CommandResult => ({ exitCode: 2, stdout: "", stderr: `${why}\n` });

const decodeJsonOption = Schema.decodeOption(Schema.fromJsonString(Schema.Json));

/** Arguments that are neither a flag nor the value after a flag (`--name value` or `--name=value`). */
const positionalArgs = (args: ReadonlyArray<string>): ReadonlyArray<string> => {
  const out: Array<string> = [];
  let skipValue = false;
  for (const [i, arg] of args.entries()) {
    if (skipValue) {
      skipValue = false;
      continue;
    }
    if (arg.startsWith("--")) {
      const next = args[i + 1];
      skipValue = !arg.includes("=") && next !== undefined && !next.startsWith("--");
      continue;
    }
    out.push(arg);
  }
  return out;
};

/** Query fields from the flags that were given, in the listed order. */
const queryFromFlags = (
  args: ReadonlyArray<string>,
  pairs: ReadonlyArray<readonly [flag: string, param: string]>,
): Record<string, string> => {
  const query: Record<string, string> = {};
  for (const [flag, param] of pairs) {
    const value = getFlag(args, flag);
    if (value) query[param] = value;
  }
  return query;
};

/** True when the flag was typed but carries no value, e.g. a trailing `--factory`. */
const flagMissingValue = (args: ReadonlyArray<string>, name: string): boolean =>
  (args.includes(name) || args.includes(`${name}=`)) && getFlag(args, name) === undefined;

const readTextFile = (path: string): Promise<string> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      return yield* fs.readFileString(path, "utf8");
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  );

export const runFactorifyCli = async (
  argv: ReadonlyArray<string>,
  opts: FactorifyCliOptions = {},
): Promise<CommandResult> => {
  const { env = process.env, machine = thisMachine() } = opts;
  const baseUrl = opts.baseUrl || planeAddress(env);
  const plane = makeControlPlane({
    baseUrl,
    workerToken: opts.bearerToken ?? env["FACTORIFY_WORKER_TOKEN"] ?? "",
    operatorToken: opts.operatorToken ?? env["FACTORIFY_OPERATOR_TOKEN"] ?? "",
    fetch: opts.fetchImpl,
  });
  const send = <C extends UseCaseContract>(entry: C, input: C["input"]["Encoded"], headers?: Readonly<Record<string, string>>): Promise<CommandResult> =>
    Effect.runPromise(relay(plane.call(entry, input, headers)));

  const [group, rawSub, rawTarget] = argv;
  /** What a command is about: a queue, run or worker. */
  const target = rawTarget?.startsWith("-") ? undefined : rawTarget;
  // A bare group lists.
  const sub = rawSub ?? (group === "queues" || group === "workers" || group === "runs" ? "list" : undefined);
  if (!group || group === "--help" || group === "-h" || group === "help") {
    return printed(
      [
        "Every day (<run> is a run's id, or the beginning of one):",
        "  factorify status                     The control plane, each machine with its version, and the queues",
        "  factorify diagnose [<run>]           Whether everything is set up, or why a run is not moving",
        "  factorify watch [<run>]              Follow a run until it is over, or everything",
        "  factorify review [--factory <id>]    What waits for a person",
        "  factorify approve <run> [--note <why>]",
        "  factorify reject <run> [--note <why>]",
        "  factorify send-back <run> --note <what to change> [--to <step>]",
        "  factorify cancel <run> [--note <why>]",
        "",
        "This machine, and the others:",
        "  factorify install control-plane      Keep the control plane running, as a service of launchd or systemd",
        "  factorify install worker             The same for a worker",
        "  factorify update [--check]           Bring this machine to the newest version, or say what is behind",
        "  factorify update --all [--check]     The same on every machine that config.toml lists",
        "  factorify uninstall control-plane    Stop and remove what install made",
        "  factorify verticals                  What each vertical holds, and what does not load",
        "",
        "These speak to a person, and --help says more of each. For a script they take --json where there is something to read.",
        "",
        "The rest prints what the control plane answers:",
        "  factorify health",
        "  factorify backup-db",
        "  factorify queues list",
        "  factorify queues push --queue <id> --factory <fid> --file <items.json|items.csv>",
        "  factorify queues pause|resume|drain <queueId>",
        "  factorify queues push-csv <file.csv> [queueId] [factoryId]",
        "  factorify runs list [--bucket human-approval] [--status <s>] [--factory <id>] [--limit 25] [--cursor <nextCursor>]",
        "  factorify runs show <runId>",
        "  factorify runs resume <runId> [--from <step>]",
        "  factorify workers list | drain <workerId> | resume <workerId>",
        "  factorify worker start [--url <control plane>] (worker start --help lists the rest)",
        "  factorify with-gpu [--queue gpu:heavy] [--memory 20gb] -- <command> [args...]",
        "  factorify bandits status [--factory <fid>] | select --factory <fid> | decay [--factory <fid>] [--factor 0.95]",
        "  factorify events list [--type <eventType>] [--run <runId>] [--factory <id>] [--worker <id>] [--limit 50] [--cursor <nextCursor>]",
        "  factorify cp list [--json]",
        "  factorify cp <use-case-id> [--<field> <value> ...] [--json '{...}']",
      ].join("\n"),
    );
  }

  const longest = COMMANDS.has(`${group} ${rawSub}`) ? 2 : 1;
  const command = COMMANDS.get(argv.slice(0, longest).join(" "));
  if (command) return runCommand(command, argv.slice(longest), { env, plane, machine, print: opts.print ?? (() => undefined), stop: opts.stop });

  if (group === "health") {
    return send(cp.admin.checkHealth, {});
  }

  if (group === "backup-db") {
    return send(cp.admin.backupDatabase, {});
  }

  if (group === "queues") {
    if (sub === "list") {
      return send(cp.queues.listQueues, {});
    }
    if (sub === "pause" || sub === "resume" || sub === "drain") {
      const qid = getFlag(argv, "--queue") ?? target;
      if (!qid) return misused("Usage: factorify queues pause|resume|drain <queueId>");
      const entry = { pause: cp.queues.pauseQueue, resume: cp.queues.resumeQueue, drain: cp.queues.drainQueue }[sub];
      return send(entry, { queueId: qid });
    }
    if (sub === "push" || sub === "push-csv") {
      // push-csv <file> [queueId] [factoryId] is the older positional form: positionals fill, in
      // that order, only the slots no flag covered, and a leftover one is an error.
      const positional = sub === "push-csv" ? [...positionalArgs(argv.slice(2))] : [];
      const filePath = getFlag(argv, "--file") ?? positional.shift();
      const qid = getFlag(argv, "--queue") ?? positional.shift() ?? "default";
      const factoryId = getFlag(argv, "--factory") ?? (sub === "push-csv" ? (positional.shift() ?? "example-editorial") : undefined);
      if (positional.length > 0) return misused(`Unexpected argument(s): ${positional.join(" ")}`);
      if (!factoryId || !filePath) return misused("Usage: factorify queues push --queue <id> --factory <fid> --file <path>");
      let raw: string;
      try {
        raw = await readTextFile(filePath);
      } catch (err) {
        return misused(`Failed to read ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (sub === "push-csv" || filePath.toLowerCase().endsWith(".csv")) {
        return send(cp.queues.pushCsvToQueue, { queueId: qid, csv: raw, factoryId }, { "Content-Type": "text/csv" });
      }
      const decoded = decodeJsonOption(raw);
      if (Option.isNone(decoded)) return misused(`Invalid JSON in ${filePath}`);
      const parsed = decoded.value;
      if (parsed === null || typeof parsed !== "object") return misused(`JSON input in ${filePath} must be an array or object`);
      // The --factory flag always wins over a factoryId inside the file. The file is checked
      // against the use case's input by the client, so it goes through the untyped contract.
      const body = Array.isArray(parsed)
        ? { factoryId, items: parsed }
        : { ...parsed, factoryId };
      const push: UseCaseContract = cp.queues.pushToQueue;
      return send(push, { ...body, queueId: qid });
    }
  }

  if (group === "runs") {
    if (sub === "list") {
      // The response carries nextCursor; pass it back with --cursor for the next page.
      const query = queryFromFlags(argv, [
        ["--bucket", "bucket"],
        ["--status", "status"],
        ["--factory", "factoryId"],
        ["--cursor", "cursor"],
        ["--limit", "limit"],
      ]);
      return send(cp.runTelemetry.listRuns, query);
    }
    if (sub === "show" && target) {
      return send(cp.runs.getRun, { runId: target });
    }
    if (sub === "resume" && target) {
      if (flagMissingValue(argv, "--from")) return misused("--from needs a step's name; leave it out to carry on where the run failed");
      const fromStage = getFlag(argv, "--from");
      return send(cp.runs.resumeRun, { runId: target, ...(fromStage ? { fromStage } : {}), invalidateDownstream: true });
    }
  }

  if (group === "workers") {
    if (sub === "list") {
      return send(cp.workers.listWorkers, {});
    }
    if (sub === "drain" && target) {
      return send(cp.workers.drainWorker, { workerId: target });
    }
    if (sub === "resume" && target) {
      return send(cp.workers.resumeWorker, { workerId: target });
    }
  }

  if (group === "with-gpu") return runWithGpu(argv.slice(1));

  if (group === "worker") {
    return runWorkerCommand(argv.slice(1), {
      env,
      baseUrl,
      version: codeVersion(machine.checkout),
      print: opts.print ?? (() => undefined),
      ...(opts.stop ? { stop: opts.stop } : {}),
    });
  }

  if (group === "bandits") {
    if (sub === "status") {
      const fid = getFlag(argv, "--factory");
      return send(cp.bandits.listBandits, fid ? { factoryId: fid } : {});
    }
    if (sub === "select") {
      const factoryId = getFlag(argv, "--factory");
      if (!factoryId) return misused("Usage: factorify bandits select --factory <fid>");
      return send(cp.bandits.selectBanditArm, { factoryId });
    }
    if (sub === "decay") {
      const rawFactor = getFlag(argv, "--factor") ?? "0.95";
      const factor = Number(rawFactor);
      // The control plane clamps to [0.5, 1]; refuse anything else rather than guess.
      if (!/^\d*\.?\d+$/.test(rawFactor) || !(factor >= 0.5 && factor <= 1)) {
        return misused(`--factor must be a number from 0.5 to 1, got '${rawFactor}'`);
      }
      if (flagMissingValue(argv, "--factory")) return misused("--factory needs a factory id; leave it out to decay every factory");
      const factoryId = getFlag(argv, "--factory");
      return send(cp.bandits.decayBandits, { ...(factoryId ? { factoryId } : {}), decayFactor: factor });
    }
  }

  if (group === "events" && sub === "list") {
    const query = queryFromFlags(argv, [
      ["--type", "eventType"],
      ["--run", "runId"],
      ["--factory", "factoryId"],
      ["--worker", "workerId"],
      ["--cursor", "cursor"],
      ["--limit", "limit"],
    ]);
    return send(cp.events.eventLog, query);
  }

  return misused(`Unknown factorify command: ${argv.join(" ")}`);
};

/** The commands that change this machine, and must not leave it half way. */
const CHANGES_THE_MACHINE: ReadonlySet<string> = new Set(["install", "uninstall", "update"]);

/** Runs one command as this process, and ends the process with it. */
export const runAsProgram = (argv: ReadonlyArray<string>, opts: Pick<FactorifyCliOptions, "machine"> = {}): void => {
  const [group = ""] = argv;
  const stopping = new AbortController();
  // These put things back, and a worker finishes or hands back its runs. Any other command ends at once.
  if (group === "worker" || CHANGES_THE_MACHINE.has(group)) for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => stopping.abort());
  if (CHANGES_THE_MACHINE.has(group)) {
    // Its terminal was closed, or the connection that it was started over is gone. That is nobody who asks it to stop.
    process.on("SIGHUP", () => undefined);
    for (const output of [process.stdout, process.stderr]) output.on("error", () => undefined);
  } else if (group !== "worker") {
    // Whoever read the output, such as `head`, has had enough.
    process.stdout.on("error", () => process.exit(1));
  }
  runFactorifyCli(argv, { ...opts, stop: stopping.signal, print: (line) => process.stdout.write(`${line}\n`) }).then(
    (res) => {
      // Ending the process sooner drops what a pipe has not taken yet.
      process.stderr.write(res.stderr, () => process.stdout.write(res.stdout, () => process.exit(res.exitCode)));
    },
    (err) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    },
  );
};

if (process.argv[1] && resolve(process.argv[1]).endsWith("/factorify-cli.ts")) runAsProgram(process.argv.slice(2));
