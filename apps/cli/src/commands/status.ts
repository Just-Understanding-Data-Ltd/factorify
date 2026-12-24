/** `factorify status`: the control plane, each machine with its version, and the queues. */
import { type AnswerOf, controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { ago, BUILD_PAGE, listed, START_WORKER, workerName } from "@factorify/application/control-plane/schemas";
import { Clock, Effect, Option } from "effect";
import type { ControlPlane } from "../control-plane";
import { type Command, printed } from "./command";
import { check } from "./diagnose";
import { decodeNames } from "./json-text";
import { table } from "./table";

const workerRow = (worker: AnswerOf<typeof cp.workers.listWorkers>["workers"][number], version: string | undefined, now: number): ReadonlyArray<string> => {
  const theirs = worker.version ?? "unknown version";
  const differs = version !== undefined && worker.version !== version;
  const workflows = Option.getOrElse(decodeNames(worker.workflows_json), () => []);
  return [
    workerName(worker.worker_id, worker.host_slug),
    worker.status,
    differs ? `${theirs}, not the control plane's` : theirs,
    worker.status === "offline" ? `last heard from ${ago(worker.last_heartbeat_at, now)}` : `${worker.in_flight} of ${worker.max_concurrency} runs`,
    workflows.length === 0 ? "no workflow" : listed(workflows, 5),
  ];
};

const queueRow = ({ id, status, running, queued, limit, max_concurrency }: AnswerOf<typeof cp.queues.listQueues>["queues"][number]): ReadonlyArray<string> => [
  id,
  status,
  `${running} of ${limit} running${limit < max_concurrency ? `, lowered from ${max_concurrency}` : ""}`,
  queued === undefined ? "" : `${queued} waiting`,
];

/** What a control plane could not use of its verticals. One that does not say holds up nothing else. */
const verticalsLeftOut = (plane: ControlPlane) =>
  plane.ask(cp.admin.diagnoseSystem, {}).pipe(
    Effect.map(({ value }) => value.checks.filter(({ code }) => code === "verticals").map(check)),
    Effect.orElseSucceed(() => []),
  );

/** A control plane and its workers, each with its machine and its version, as lines. */
export const describeFleet = Effect.fnUntraced(function* (plane: ControlPlane) {
  const { version, pageBuilt } = (yield* plane.ask(cp.admin.checkHealth, {})).value;
  const { workers } = (yield* plane.ask(cp.workers.listWorkers, {})).value;
  const now = yield* Clock.currentTimeMillis;
  const page = pageBuilt === undefined ? "" : pageBuilt ? " The workbench's page is built." : ` The workbench's page is not built: ${BUILD_PAGE}`;
  return [
    `Factorify ${version ?? "of an unknown version"} at ${plane.baseUrl}.${page}`,
    ...(yield* verticalsLeftOut(plane)),
    "",
    "Workers",
    ...(workers.length === 0 ? [`  None is registered. Start one: ${START_WORKER}`] : table(workers.map((worker) => workerRow(worker, version, now)))),
  ];
});

export const status: Command = {
  usage: [
    "Usage: factorify status [--json]",
    "",
    "Shows the control plane, each machine with its version, and the queues. factorify diagnose says what needs doing.",
  ],
  takes: { words: [0, 0], values: [], switches: ["json"] },
  run: Effect.fnUntraced(function* ({ switches }, { plane }) {
    if (switches.has("json")) {
      const entries = [["Health", cp.admin.checkHealth], ["Workers", cp.workers.listWorkers], ["Queues", cp.queues.listQueues]] as const;
      const answers = yield* Effect.forEach(entries, ([label, entry]) =>
        plane.call(entry, {}).pipe(
          Effect.match({
            onSuccess: (reply) => ({ ok: true, line: `${label} (${reply.status}): ${reply.text}` }),
            onFailure: ({ reason, status: code, message, text }) => ({ ok: false, line: `${label} (${code}): ${reason === "transport" ? message : text}` }),
          }),
        ),
      );
      return printed(answers.map(({ line }) => line).join("\n"), answers.every(({ ok }) => ok) ? 0 : 1);
    }
    const fleet = yield* describeFleet(plane);
    const { queues } = (yield* plane.ask(cp.queues.listQueues, {})).value;
    return printed([...fleet, "", "Queues", ...table(queues.map(queueRow))].join("\n"));
  }),
};
