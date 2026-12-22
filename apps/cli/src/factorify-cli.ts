import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NodeFileSystem } from "@effect/platform-node";
import { Effect, FileSystem, Option, type Result, Schema } from "effect";
import {
  type ControlPlaneCallOptions,
  type ControlPlaneClientError,
  controlPlaneCatalog,
  controlPlaneContracts as cp,
  type ControlPlaneFetch,
  type ControlPlaneReply,
  findCatalogEntry,
  makeControlPlaneClient,
  type UseCaseContract,
} from "@tx-agent-kit/application/control-plane/catalog";
import { readFlags } from "./flags";
import { runWorkerCommand } from "./worker-start";

interface FactorifyCliOptions {
  readonly baseUrl?: string;
  readonly bearerToken?: string;
  readonly operatorToken?: string;
  readonly fetchImpl?: ControlPlaneFetch;
  /** Where a command that keeps running prints as it goes. */
  readonly print?: (line: string) => void;
  /** Ends a command that keeps running. */
  readonly stop?: AbortSignal;
}

interface FactorifyCliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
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

/** backup-db waits for the whole backup, which can take minutes on a large database. */
const BACKUP_TIMEOUT_MS = 15 * 60_000;

/** Ordinary calls give up after 30 s; backup-db overrides it. */
const CALL_TIMEOUT_MS = 30_000;

/** A control-plane answer, or why there was none. */
type Answer = Result.Result<ControlPlaneReply, ControlPlaneClientError>;

const toCliResult = (answer: Answer): FactorifyCliResult => {
  if (answer._tag === "Success") return { exitCode: 0, stdout: `${answer.success.text}\n`, stderr: "" };
  const { reason, message, text } = answer.failure;
  if (reason === "transport") return { exitCode: 1, stdout: "", stderr: `HTTP request failed: ${message}\n` };
  // Refused before sending: print what the control plane answers to the same input.
  if (reason === "input") {
    return { exitCode: 1, stdout: `${JSON.stringify({ error: message, code: "bad_request" })}\n`, stderr: "" };
  }
  // The control plane answers everything with JSON, so this came from a proxy or another server.
  return { exitCode: 1, stdout: `${text}\n`, stderr: reason === "decode" ? "The answer is not JSON, so it is not the control plane's. Is the address right?\n" : "" };
};

/**
 * A use case's input from `--name value` and `--name=value` flags, over the fields of an optional
 * `--json '{...}'` object. Flag values are text.
 */
const inputFromFlags = (
  args: ReadonlyArray<string>,
): { readonly _tag: "input"; readonly input: Schema.JsonObject } | { readonly _tag: "usage"; readonly message: string } => {
  const flags = readFlags(args);
  if (!flags.ok) return { _tag: "usage", message: flags.message };
  const { json, ...fields } = Object.fromEntries(flags.values);
  if (json === undefined) return { _tag: "input", input: fields };
  const decoded = Schema.decodeOption(Schema.fromJsonString(Schema.JsonObject))(json);
  if (Option.isNone(decoded)) return { _tag: "usage", message: "--json must be a JSON object" };
  return { _tag: "input", input: { ...decoded.value, ...fields } };
};

const cpUsage = [
  "Usage: factorify cp list [--json]",
  "       factorify cp <use-case-id> [--<field> <value> ...] [--json '{...}']",
  "Flag values are sent as text; give numbers, booleans and lists in --json.",
].join("\n");

const readTextFile = (path: string): Promise<string> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      return yield* fs.readFileString(path, "utf8");
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  );

/** Skill folder names under a skills directory, sorted; null when the directory is missing. */
const listSkillNames = (skillsDir: string): Promise<ReadonlyArray<string> | null> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      if (!(yield* fs.exists(skillsDir))) return null;
      const names: Array<string> = [];
      for (const entry of yield* fs.readDirectory(skillsDir)) {
        const info = yield* fs.stat(resolve(skillsDir, entry));
        if (info.type === "Directory") names.push(entry);
      }
      return names.sort();
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  );

/** Copies the bundled skill; an existing copy that differs is kept unless `force` is set. */
const installSkillFile = (
  srcSkill: string,
  destDir: string,
  destFile: string,
  force: boolean,
): Promise<"missing" | "installed" | "unchanged" | "differs"> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      if (!(yield* fs.exists(srcSkill))) return "missing" as const;
      if (yield* fs.exists(destFile)) {
        const [src, dest] = [yield* fs.readFileString(srcSkill, "utf8"), yield* fs.readFileString(destFile, "utf8")];
        if (src === dest) return "unchanged" as const;
        if (!force) return "differs" as const;
      }
      yield* fs.makeDirectory(destDir, { recursive: true });
      yield* fs.copyFile(srcSkill, destFile);
      return "installed" as const;
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  );

export const runFactorifyCli = async (
  argv: ReadonlyArray<string>,
  opts: FactorifyCliOptions = {},
): Promise<FactorifyCliResult> => {
  const baseUrl = (
    opts.baseUrl ||
    process.env.FACTORIFY_URL ||
    process.env.FACTORIFY_CONTROL_PLANE_URL ||
    "http://127.0.0.1:4310"
  ).replace(/\/$/, "");
  const token = opts.bearerToken ?? process.env.FACTORIFY_WORKER_TOKEN ?? "";
  const operatorToken = opts.operatorToken ?? process.env.FACTORIFY_OPERATOR_TOKEN ?? "";
  const client = makeControlPlaneClient({ baseUrl, ...(opts.fetchImpl ? { fetch: opts.fetchImpl } : {}) });
  /** The token a use case asks for; an operator's call without an operator token sends the worker's, if any. */
  const authFor = (entry: UseCaseContract): Record<string, string> => {
    const sent = entry.auth === "worker-bearer" ? token : operatorToken || token;
    return sent ? { Authorization: `Bearer ${sent}` } : {};
  };
  const send = <C extends UseCaseContract>(
    entry: C,
    input: C["input"]["Encoded"],
    options: ControlPlaneCallOptions = {},
  ): Promise<Answer> =>
    Effect.runPromise(
      Effect.result(client.call(entry, input, { ...options, headers: { ...authFor(entry), ...options.headers }, signal: options.signal ?? AbortSignal.timeout(CALL_TIMEOUT_MS) })),
    );

  const [group, rawSub, arg3] = argv;
  // A bare group lists, as the older `pnpm factorify queues` did.
  const sub = rawSub ?? (group === "queues" || group === "workers" || group === "runs" ? "list" : undefined);
  if (!group || group === "--help" || group === "-h" || group === "help") {
    return {
      exitCode: 0,
      stderr: "",
      stdout:
        [
          "Factorify Operator CLI (Control Plane + Bundled .agents Skill)",
          "",
          "Commands:",
          "  factorify status | health",
          "  factorify backup-db",
          "  factorify queues list",
          "  factorify queues push --queue <id> --factory <fid> --file <items.json|items.csv>",
          "  factorify queues pause|resume|drain <queueId>",
          "  factorify queues push-csv <file.csv> [queueId] [factoryId]",
          "  factorify runs list [--bucket human-approval] [--status <s>] [--factory <id>] [--limit 25] [--cursor <nextCursor>]",
          "  factorify runs show <runId>",
          "  factorify runs resume <runId> [--from <step>]",
          "  factorify workers list | drain <workerId>",
          "  factorify worker start [--url <control plane>] (worker start --help lists the rest)",
          "  factorify bandits status [--factory <fid>] | select --factory <fid> | decay [--factory <fid>] [--factor 0.95]",
          "  factorify events list [--type <eventType>] [--run <runId>] [--factory <id>] [--worker <id>] [--limit 50] [--cursor <nextCursor>]",
          "  factorify skills [list | show <name>] [--dir .agents/skills]",
          "  factorify skills install [--dir .agents/skills] [--force]",
          "  factorify cp list [--json]",
          "  factorify cp <use-case-id> [--<field> <value> ...] [--json '{...}']",
        ].join("\n") + "\n",
    };
  }

  if (group === "skills" && sub === "install") {
    const targetRoot = resolve(getFlag(argv, "--dir") ?? ".agents/skills");
    const here = dirname(fileURLToPath(import.meta.url));
    const srcSkill = resolve(here, "../../../.agents/skills/durable-run-config/SKILL.md");
    const destDir = resolve(targetRoot, "durable-run-config");
    const destFile = resolve(destDir, "SKILL.md");
    if (resolve(srcSkill) === resolve(destFile)) {
      return { exitCode: 0, stderr: "", stdout: `${JSON.stringify({ ok: true, installed: destFile, unchanged: true })}\n` };
    }
    try {
      const outcome = await installSkillFile(srcSkill, destDir, destFile, argv.includes("--force"));
      if (outcome === "missing") {
        return { exitCode: 1, stdout: "", stderr: `Bundled skill not found at ${srcSkill}\n` };
      }
      if (outcome === "differs") {
        return {
          exitCode: 2,
          stdout: "",
          stderr: `${destFile} has local changes; rerun with --force to replace it with the bundled skill\n`,
        };
      }
      return {
        exitCode: 0,
        stderr: "",
        stdout: `${JSON.stringify({ ok: true, installed: destFile, ...(outcome === "unchanged" ? { unchanged: true } : {}) })}\n`,
      };
    } catch (err) {
      return { exitCode: 1, stdout: "", stderr: `Failed to install skill: ${err instanceof Error ? err.message : String(err)}\n` };
    }
  }

  if (group === "skills" && (sub === undefined || sub === "list" || sub === "--dir")) {
    const skillsDir = resolve(getFlag(argv, "--dir") ?? ".agents/skills");
    const names = await listSkillNames(skillsDir);
    if (names === null) return { exitCode: 0, stderr: "", stdout: `No skills found in ${skillsDir}\n` };
    return { exitCode: 0, stderr: "", stdout: `Skills: ${names.join(", ")}\n` };
  }

  if (group === "skills" && sub === "show") {
    const name = arg3 && !arg3.startsWith("-") ? arg3 : undefined;
    if (!name) return { exitCode: 2, stdout: "", stderr: "Usage: factorify skills show <name> [--dir .agents/skills]\n" };
    const skillFile = resolve(getFlag(argv, "--dir") ?? ".agents/skills", name, "SKILL.md");
    try {
      return { exitCode: 0, stderr: "", stdout: await readTextFile(skillFile) };
    } catch {
      return { exitCode: 1, stdout: "", stderr: `Skill not found: ${name}\n` };
    }
  }

  if (group === "health") {
    return toCliResult(await send(cp.admin.checkHealth, {}));
  }

  if (group === "status") {
    const parts = await Promise.all([
      send(cp.admin.checkHealth, {}).then((answer) => ({ label: "Health", answer })),
      send(cp.workers.listWorkers, {}).then((answer) => ({ label: "Workers", answer })),
      send(cp.queues.listQueues, {}).then((answer) => ({ label: "Queues", answer })),
    ]);
    const failed = parts.some((p) => p.answer._tag === "Failure");
    const stdout = parts
      .map(({ label, answer }) =>
        answer._tag === "Success"
          ? `${label} (${answer.success.status}): ${answer.success.text}`
          : `${label} (${answer.failure.status}): ${answer.failure.reason === "transport" ? answer.failure.message : answer.failure.text}`,
      )
      .join("\n");
    return { exitCode: failed ? 1 : 0, stdout: `${stdout}\n`, stderr: "" };
  }

  if (group === "backup-db") {
    // The backup (VACUUM INTO, integrity check, R2 upload) runs inside the request.
    return toCliResult(await send(cp.admin.backupDatabase, {}, { signal: AbortSignal.timeout(BACKUP_TIMEOUT_MS) }));
  }

  if (group === "cp") {
    if (sub === undefined) return { exitCode: 2, stdout: "", stderr: `${cpUsage}\n` };
    if (sub === "--help" || sub === "-h" || sub === "help") return { exitCode: 0, stdout: `${cpUsage}\n`, stderr: "" };
    if (sub === "list") {
      if (argv.includes("--json")) {
        const entries = controlPlaneCatalog.map(({ id, summary, auth, http, effects }) => ({
          id,
          method: http.method,
          path: http.path,
          auth,
          readOnly: effects.readOnly,
          summary,
        }));
        return { exitCode: 0, stderr: "", stdout: `${JSON.stringify(entries, null, 2)}\n` };
      }
      const width = Math.max(...controlPlaneCatalog.map((entry) => entry.id.length));
      const lines = controlPlaneCatalog.map(
        (entry) => `${entry.id.padEnd(width)}  ${entry.http.method} ${entry.http.path}  ${entry.summary}`,
      );
      return { exitCode: 0, stderr: "", stdout: `${lines.join("\n")}\n` };
    }
    const entry = findCatalogEntry(sub);
    if (!entry) return { exitCode: 2, stdout: "", stderr: `Unknown use case: ${sub}. Run 'factorify cp list' for every id.\n` };
    const parsed = inputFromFlags(argv.slice(2));
    if (parsed._tag === "usage") return { exitCode: 2, stdout: "", stderr: `${parsed.message}\n${cpUsage}\n` };
    return toCliResult(await send(entry, parsed.input));
  }

  if (group === "queues") {
    if (sub === "list") {
      return toCliResult(await send(cp.queues.listQueues, {}));
    }
    if (sub === "pause" || sub === "resume" || sub === "drain") {
      const qid = getFlag(argv, "--queue") ?? (arg3 && !arg3.startsWith("-") ? arg3 : undefined);
      if (!qid) return { exitCode: 2, stdout: "", stderr: "Usage: factorify queues pause|resume|drain <queueId>\n" };
      const entry = { pause: cp.queues.pauseQueue, resume: cp.queues.resumeQueue, drain: cp.queues.drainQueue }[sub];
      return toCliResult(await send(entry, { queueId: qid }));
    }
    if (sub === "push" || sub === "push-csv") {
      // push-csv <file> [queueId] [factoryId] is the older positional form: positionals fill, in
      // that order, only the slots no flag covered, and a leftover one is an error.
      const positional = sub === "push-csv" ? [...positionalArgs(argv.slice(2))] : [];
      const filePath = getFlag(argv, "--file") ?? positional.shift();
      const qid = getFlag(argv, "--queue") ?? positional.shift() ?? "default";
      const factoryId = getFlag(argv, "--factory") ?? (sub === "push-csv" ? (positional.shift() ?? "example-editorial") : undefined);
      if (positional.length > 0) {
        return { exitCode: 2, stdout: "", stderr: `Unexpected argument(s): ${positional.join(" ")}\n` };
      }
      if (!factoryId || !filePath) {
        return { exitCode: 2, stdout: "", stderr: "Usage: factorify queues push --queue <id> --factory <fid> --file <path>\n" };
      }
      let raw: string;
      try {
        raw = await readTextFile(filePath);
      } catch (err) {
        return { exitCode: 2, stdout: "", stderr: `Failed to read ${filePath}: ${err instanceof Error ? err.message : String(err)}\n` };
      }
      if (sub === "push-csv" || filePath.toLowerCase().endsWith(".csv")) {
        return toCliResult(
          await send(
            cp.queues.pushCsvToQueue,
            { queueId: qid, csv: raw, factoryId },
            { headers: { "Content-Type": "text/csv" } },
          ),
        );
      }
      const decoded = decodeJsonOption(raw);
      if (Option.isNone(decoded)) {
        return { exitCode: 2, stdout: "", stderr: `Invalid JSON in ${filePath}\n` };
      }
      const parsed = decoded.value;
      if (parsed === null || typeof parsed !== "object") {
        return { exitCode: 2, stdout: "", stderr: `JSON input in ${filePath} must be an array or object\n` };
      }
      // The --factory flag always wins over a factoryId inside the file. The file is checked
      // against the use case's input by the client, so it goes through the untyped contract.
      const body = Array.isArray(parsed)
        ? { factoryId, items: parsed }
        : { ...parsed, factoryId };
      const push: UseCaseContract = cp.queues.pushToQueue;
      return toCliResult(await send(push, { ...body, queueId: qid }));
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
      return toCliResult(await send(cp.runTelemetry.listRuns, query));
    }
    if (sub === "show" && arg3 && !arg3.startsWith("-")) {
      return toCliResult(await send(cp.runs.getRun, { runId: arg3 }));
    }
    if (sub === "resume" && arg3 && !arg3.startsWith("-")) {
      if (flagMissingValue(argv, "--from")) {
        return { exitCode: 2, stdout: "", stderr: "--from needs a step's name; leave it out to carry on where the run failed\n" };
      }
      const fromStage = getFlag(argv, "--from");
      return toCliResult(
        await send(cp.runs.resumeRun, { runId: arg3, ...(fromStage ? { fromStage } : {}), invalidateDownstream: true }),
      );
    }
  }

  if (group === "workers") {
    if (sub === "list") {
      return toCliResult(await send(cp.workers.listWorkers, {}));
    }
    if (sub === "drain" && arg3 && !arg3.startsWith("-")) {
      return toCliResult(await send(cp.workers.drainWorker, { workerId: arg3 }));
    }
  }

  if (group === "worker") {
    return runWorkerCommand(argv.slice(1), {
      env: process.env,
      baseUrl,
      print: opts.print ?? (() => undefined),
      ...(opts.stop ? { stop: opts.stop } : {}),
    });
  }

  if (group === "bandits") {
    if (sub === "status") {
      const fid = getFlag(argv, "--factory");
      return toCliResult(await send(cp.bandits.listBandits, fid ? { factoryId: fid } : {}));
    }
    if (sub === "select") {
      const factoryId = getFlag(argv, "--factory");
      if (!factoryId) return { exitCode: 2, stdout: "", stderr: "Usage: factorify bandits select --factory <fid>\n" };
      return toCliResult(await send(cp.bandits.selectBanditArm, { factoryId }));
    }
    if (sub === "decay") {
      const rawFactor = getFlag(argv, "--factor") ?? "0.95";
      const factor = Number(rawFactor);
      // The control plane clamps to [0.5, 1]; refuse anything else rather than guess.
      if (!/^\d*\.?\d+$/.test(rawFactor) || !(factor >= 0.5 && factor <= 1)) {
        return {
          exitCode: 2,
          stdout: "",
          stderr: `--factor must be a number from 0.5 to 1, got '${rawFactor}'\n`,
        };
      }
      if (flagMissingValue(argv, "--factory")) {
        return { exitCode: 2, stdout: "", stderr: "--factory needs a factory id; leave it out to decay every factory\n" };
      }
      const factoryId = getFlag(argv, "--factory");
      return toCliResult(await send(cp.bandits.decayBandits, { ...(factoryId ? { factoryId } : {}), decayFactor: factor }));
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
    return toCliResult(await send(cp.events.eventLog, query));
  }

  return { exitCode: 2, stdout: "", stderr: `Unknown factorify command: ${argv.join(" ")}\n` };
};

const isDirectExec = Boolean(
  process.argv[1] && resolve(process.argv[1]).endsWith("/factorify-cli.ts"),
);

if (isDirectExec) {
  const stopping = new AbortController();
  // Only a worker needs time to finish or hand back its runs; any other command ends at once.
  if (process.argv[2] === "worker") for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => stopping.abort());
  runFactorifyCli(process.argv.slice(2), { stop: stopping.signal, print: (line) => process.stdout.write(`${line}\n`) }).then(
    (res) => {
      // Ending the process sooner drops what a pipe has not taken yet.
      process.stderr.write(res.stderr, () => process.stdout.write(res.stdout, () => process.exit(res.exitCode)));
    },
    (err) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    },
  );
}
