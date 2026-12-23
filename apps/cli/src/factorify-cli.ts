import { resolve } from "node:path";
import { codeVersion } from "@factorify/config";
import type { ControlPlaneFetch } from "@factorify/application/control-plane/catalog";
import { cancel } from "./commands/cancel";
import { type Command, type CommandResult, printed, runCommand } from "./commands/command";
import { cpCall, cpList } from "./commands/cp";
import { diagnose } from "./commands/diagnose";
import { install, uninstall } from "./commands/install";
import { approve, reject, review, sendBack } from "./commands/review";
import { SHORTCUTS } from "./commands/shortcuts";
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
  ...SHORTCUTS,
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
  const [group] = argv;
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
        "  factorify worker start               This machine as a worker, until you stop it",
        "  factorify with-gpu -- <command>      A command of your own, when it is its turn on this machine's GPU",
        "  factorify verticals                  What each vertical holds, and what does not load",
        "",
        "These speak to a person, and --help says more of each. For a script they take --json where there is something to read.",
        "",
        "The rest prints what the control plane answers:",
        ...[...SHORTCUTS.map(([, { usage }]) => usage[0] ?? ""), ...cpCall.usage.slice(0, 2)].map((line) => line.replace(/^(Usage:)? +/, "  ")),
      ].join("\n"),
    );
  }

  // A bare group lists.
  const name = [argv.slice(0, 2).join(" "), group, ...(argv.length === 1 ? [`${group} list`] : [])].find((one) => COMMANDS.has(one)) ?? "";
  const command = COMMANDS.get(name);
  if (command) return runCommand(command, argv.slice(name.split(" ").length), { env, plane, machine, print: opts.print ?? (() => undefined), stop: opts.stop });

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

  return { exitCode: 2, stdout: "", stderr: `Unknown factorify command: ${argv.join(" ")}\n` };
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
