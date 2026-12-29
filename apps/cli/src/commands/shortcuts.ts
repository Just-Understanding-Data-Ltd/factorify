/** Short names for the use cases of the control plane that are typed most. What it answers is printed as it is. */
import { controlPlaneContracts as cp, type UseCaseContract } from "@factorify/application/control-plane/catalog";
import { Effect, FileSystem, Option, type Schema } from "effect";
import { MISSING } from "../flags";
import { type Command, misuse } from "./command";
import { relay } from "./cp";
import { decodeJson } from "./json-text";
import { namesIn } from "./update-check";
import { whyReplaced } from "./use-case-fields";

interface Shortcut {
  /** What follows its name. */
  readonly usage?: string;
  /** The field that each word fills. All of them are needed. */
  readonly words?: ReadonlyArray<string>;
  /** The field that each option fills, in the order in which they are sent. An option wins over a word. */
  readonly options?: Readonly<Record<string, string>>;
  /** Fields that cannot be left out. */
  readonly needs?: ReadonlyArray<string>;
  /** Fields that are always sent. */
  readonly fixed?: Schema.JsonObject;
  /** What is wrong with the options, when the control plane would not say so. */
  readonly problem?: (values: ReadonlyMap<string, string>) => string | undefined;
  /** How the text of a field is read, where the use case takes something other than text. */
  readonly reads?: Readonly<Record<string, Reading>>;
}

/** What a field takes, in words, and what is made of the text that was typed: undefined when it cannot be that. */
interface Reading {
  readonly takes: string;
  readonly from: (text: string) => Schema.Json | undefined;
}

/** What takes a limit off, or an address, where leaving the option out keeps what there is. */
const NONE = "none";
const orNone = ({ takes, from }: Reading): Reading => ({ takes: `${takes}, or ${NONE} to take it off`, from: (text) => (text === NONE ? null : from(text)) });
const dollars: Reading = { takes: "an amount in dollars, such as 25 or 0.5", from: (text) => (/^\d+(\.\d+)?$/.test(text) ? Number(text) : undefined) };
const wholeNumber: Reading = { takes: "a whole number", from: (text) => (/^\d+$/.test(text) ? Number(text) : undefined) };
const address: Reading = { takes: "an address", from: (text) => text };
const names: Reading = { takes: "names with commas between them", from: (text) => [...namesIn(text)] };
const trueOrFalse: Reading = { takes: "true or false", from: (text) => (text === "true" ? true : text === "false" ? false : undefined) };

const shortcut = (name: string, entry: UseCaseContract, { usage = "", words = [], options = {}, needs = words, fixed = {}, problem = () => undefined, reads = {} }: Shortcut = {}): [string, Command] => [
  name,
  {
    usage: [`Usage: factorify ${name} ${usage}`.trimEnd()],
    takes: { words: [0, words.length], values: Object.keys(options), switches: [] },
    run: ({ words: typed, values }, { plane }) => {
      const pairs = [...words.map((field, i) => [field, typed[i]] as const), ...Object.entries(options).map(([option, field]) => [field, values.get(option)] as const)];
      const typedFields = pairs.flatMap(([field, value]) => (value === undefined ? [] : [[field, value] as const]));
      const input: Record<string, Schema.Json> = {};
      for (const [field, text] of typedFields) {
        const reading = reads[field];
        const value = reading === undefined ? text : reading.from(text);
        if (value === undefined) {
          const option = Object.entries(options).find(([, of]) => of === field)?.[0] ?? field;
          return Effect.fail(misuse(`--${option} cannot be "${text}". It takes ${reading?.takes ?? "text"}`));
        }
        input[field] = value;
      }
      const missing = needs.find((field) => input[field] === undefined);
      if (missing !== undefined) {
        const option = Object.entries(options).find(([, of]) => of === missing)?.[0];
        return Effect.fail(misuse(option === undefined ? MISSING : `--${option} is missing`));
      }
      const why = problem(values) ?? whyReplaced(entry, input);
      return why === undefined ? relay(plane, plane.call(entry, { ...input, ...fixed })) : Effect.fail(misuse(why));
    },
  },
];

const queue = { usage: "<queueId>", words: ["queueId"], options: { queue: "queueId" } };
const workspace = { usage: "<workspaceId>", words: ["workspaceId"] };
const outbound = { usage: "<webhookId>", words: ["webhookId"] };
/** What an outbound webhook is set up with, as options. */
const OUTBOUND_OPTIONS = { name: "name", url: "url", events: "events", workspace: "workspaceId", "workbench-url": "workbenchUrl", enabled: "enabled" };
const OUTBOUND_READS = { events: names, enabled: trueOrFalse };
const NOTHING_NAMED = (values: ReadonlyMap<string, string>, instead: string) => (values.size === 0 ? `Name at least one option to change. ${instead}` : undefined);
const worker = { usage: "<workerId>", words: ["workerId"] };

/** Pushes what a file holds. `push-csv` is the older form: its words fill, in this order, only what no option says. */
const push = (name: string, usage: string, isCsv: boolean): [string, Command] => [
  name,
  {
    usage: [`Usage: factorify ${name} ${usage}`],
    takes: { words: [0, isCsv ? 3 : 0], values: ["file", "queue", "factory", "workspace"], switches: [] },
    run: Effect.fnUntraced(function* ({ words, values }, { plane }) {
      const left = [...words];
      const path = values.get("file") ?? left.shift();
      const queueId = values.get("queue") ?? left.shift() ?? "default";
      const factoryId = values.get("factory") ?? left.shift();
      if (left.length > 0) return yield* misuse(`Unexpected argument: ${left.join(" ")}`);
      if (path === undefined || factoryId === undefined) return yield* misuse(MISSING);
      const workspaceId = values.get("workspace");
      const whose = workspaceId === undefined ? {} : { workspaceId };

      const fs = yield* FileSystem.FileSystem;
      const text = yield* fs.readFileString(path).pipe(Effect.mapError(({ message }) => misuse(`Failed to read ${path}: ${message}`)));
      if (isCsv || path.toLowerCase().endsWith(".csv")) {
        return yield* relay(plane, plane.call(cp.queues.pushCsvToQueue, { queueId, csv: text, factoryId, ...whose }, { "Content-Type": "text/csv" }));
      }
      const held = Option.getOrUndefined(decodeJson(text));
      if (held === undefined) return yield* misuse(`Invalid JSON in ${path}`);
      if (held === null || typeof held !== "object") return yield* misuse(`JSON input in ${path} must be an array or object`);
      // An option wins over a factoryId or a workspaceId in the file. The client checks what the file holds against the
      // use case's input, so it goes through the untyped contract.
      const entry: UseCaseContract = cp.queues.pushToQueue;
      return yield* relay(plane, plane.call(entry, { ...(Array.isArray(held) ? { items: held } : held), factoryId, queueId, ...whose }));
    }),
  },
];

const decay: Command = {
  usage: ["Usage: factorify bandits decay [--factory <id>] [--factor 0.95]"],
  takes: { words: [0, 0], values: ["factory", "factor"], switches: [] },
  run: ({ values }, { plane }) => {
    const [factoryId, factor] = [values.get("factory"), values.get("factor")];
    const decayFactor = factor === undefined ? undefined : /^\d*\.?\d+$/.test(factor) ? Number(factor) : 0;
    // The control plane would make the nearest of these of any other number.
    if (decayFactor !== undefined && (decayFactor < 0.5 || decayFactor > 1)) return Effect.fail(misuse(`--factor must be a number from 0.5 to 1, got '${factor}'`));
    return relay(plane, plane.call(cp.bandits.decayBandits, { ...(factoryId === undefined ? {} : { factoryId }), ...(decayFactor === undefined ? {} : { decayFactor }) }));
  },
};

const EVENT_TYPES: ReadonlyArray<string> = cp.events.ingestEvent.input.fields.eventType.literals;

export const SHORTCUTS: ReadonlyArray<[string, Command]> = [
  shortcut("health", cp.admin.checkHealth),
  shortcut("backup-db", cp.admin.backupDatabase),
  shortcut("queues list", cp.queues.listQueues),
  push("queues push", "[--queue <id>] --factory <id> [--workspace <id>] --file <items.json|items.csv>", false),
  push("queues push-csv", "<file.csv> <queueId> <factoryId> [--workspace <id>]", true),
  shortcut("queues pause", cp.queues.pauseQueue, queue),
  shortcut("queues resume", cp.queues.resumeQueue, queue),
  shortcut("queues drain", cp.queues.drainQueue, queue),
  // The answer has nextCursor: with --cursor it gives the next page.
  shortcut("runs list", cp.runTelemetry.listRuns, {
    usage: "[--bucket human-approval] [--status <status>] [--factory <id>] [--workspace <id>] [--order best] [--limit 25] [--cursor <nextCursor>]",
    options: { bucket: "bucket", status: "status", factory: "factoryId", workspace: "workspaceId", order: "order", cursor: "cursor", limit: "limit" },
  }),
  shortcut("workspaces list", cp.runTelemetry.listWorkspaces, { usage: "[--limit 200]", options: { limit: "limit" } }),
  shortcut("workspaces budgets", cp.workspaceBudgets.listWorkspaceBudgets, { usage: "[--limit 200]", options: { limit: "limit" } }),
  shortcut("workspaces budget", cp.workspaceBudgets.getWorkspaceBudget, workspace),
  // A limit that is not named stays as it is, as an option that is left out does everywhere. `cp workspaces.setBudget` gives a whole budget.
  shortcut("workspaces set-budget", cp.workspaceBudgets.changeWorkspaceBudget, {
    usage: `<workspaceId> [--monthly-usd <dollars|${NONE}>] [--per-run-usd <dollars|${NONE}>] [--max-concurrent-runs <n|${NONE}>]`,
    words: ["workspaceId"],
    options: { "monthly-usd": "monthlyUsdCap", "per-run-usd": "perRunUsdCap", "max-concurrent-runs": "maxConcurrentRuns" },
    reads: { monthlyUsdCap: orNone(dollars), perRunUsdCap: orNone(dollars), maxConcurrentRuns: orNone(wholeNumber) },
    problem: (values) => NOTHING_NAMED(values, "To take the budget off: factorify workspaces remove-budget <workspaceId>"),
  }),
  shortcut("workspaces remove-budget", cp.workspaceBudgets.removeWorkspaceBudget, workspace),
  shortcut("workspaces usage", cp.workspaceBudgets.getWorkspaceUsage, workspace),
  shortcut("outbound-webhooks list", cp.outboundWebhooks.listOutboundWebhooks),
  shortcut("outbound-webhooks create", cp.outboundWebhooks.createOutboundWebhook, {
    usage: "--name <name> --url <address> --events <event,event> [--workspace <id>] [--workbench-url <address>] [--enabled false]",
    options: OUTBOUND_OPTIONS,
    needs: ["name", "url", "events"],
    reads: OUTBOUND_READS,
  }),
  shortcut("outbound-webhooks show", cp.outboundWebhooks.getOutboundWebhook, outbound),
  shortcut("outbound-webhooks update", cp.outboundWebhooks.updateOutboundWebhook, {
    usage: `<webhookId> [--name <name>] [--url <address>] [--events <event,event>] [--workspace <id|*>] [--workbench-url <address|${NONE}>] [--enabled true|false]`,
    words: ["webhookId"],
    options: OUTBOUND_OPTIONS,
    reads: { ...OUTBOUND_READS, workbenchUrl: orNone(address) },
    problem: (values) => NOTHING_NAMED(values, "To see it: factorify outbound-webhooks show <webhookId>"),
  }),
  shortcut("outbound-webhooks delete", cp.outboundWebhooks.deleteOutboundWebhook, outbound),
  shortcut("outbound-webhooks rotate-secret", cp.outboundWebhooks.rotateOutboundWebhookSecret, outbound),
  shortcut("outbound-webhooks deliveries", cp.outboundWebhooks.listOutboundWebhookDeliveries, { usage: "<webhookId> [--limit 50]", words: ["webhookId"], options: { limit: "limit" } }),
  shortcut("outbound-webhooks ping", cp.outboundWebhooks.pingOutboundWebhook, outbound),
  shortcut("runs show", cp.runs.getRun, { usage: "<runId>", words: ["runId"] }),
  shortcut("runs resume", cp.runs.resumeRun, { usage: "<runId> [--from <step>]", words: ["runId"], options: { from: "fromStage" }, fixed: { invalidateDownstream: true } }),
  shortcut("workers list", cp.workers.listWorkers),
  shortcut("workers drain", cp.workers.drainWorker, worker),
  shortcut("workers resume", cp.workers.resumeWorker, worker),
  shortcut("bandits status", cp.bandits.listBandits, { usage: "[--factory <id>]", options: { factory: "factoryId" } }),
  shortcut("bandits select", cp.bandits.selectBanditArm, { usage: "--factory <id>", options: { factory: "factoryId" }, needs: ["factoryId"] }),
  ["bandits decay", decay],
  shortcut("events list", cp.events.eventLog, {
    usage: "[--type <eventType>] [--run <runId>] [--factory <id>] [--worker <id>] [--limit 50] [--cursor <nextCursor>]",
    options: { type: "eventType", run: "runId", factory: "factoryId", worker: "workerId", cursor: "cursor", limit: "limit" },
    // The control plane finds none of a type that it does not know, as this command may be newer.
    problem: (values) => {
      const unknown = namesIn(values.get("type")).find((type) => !EVENT_TYPES.includes(type));
      return unknown === undefined ? undefined : `There is no event type "${unknown}". There are: ${EVENT_TYPES.join(", ")}`;
    },
  }),
];
