/** The control plane, open to be looked at while a random history is carried out on it. */
import { Effect, Option, Schema } from "effect";
import { readEconomics } from "@domains/factory-runs";
import { TotalsSum } from "@domains/spend";
import type { OpenHistoryTrial } from "@factorify/sdk/journal-rules/histories/testing";
import { HUMAN_APPROVAL_SIGNAL } from "@factorify/sdk/protocol";
import { resolveApproval } from "../../../features/approvals/use-cases";
import { cancelRun } from "../../../features/runs/run-control";
import { sendRunSignal } from "../../../features/workflow-signals/use-cases";
import { t } from "../testing";
import { journalOf, openTrial, statusOf } from "../trial/testing";

const rows = <A>(shape: Schema.Decoder<A>, query: string): ReadonlyArray<A> =>
  Schema.decodeUnknownSync(Schema.Array(shape))(t.db.raw.prepare(query).all());

const Transition = Schema.Struct({ event_type: Schema.String, fromStatus: Schema.String, toStatus: Schema.String });
/** Every way a run may move, as docs/tx/design/durable-execution-invariants.yml has them, and the event that says so. */
const MOVES: ReadonlyArray<string> = [
  "queued running run_claimed",
  "queued cancelled run_cancelled",
  "running queued run_transitioned",
  "running sleeping run_transitioned",
  "running waiting-human-review run_transitioned",
  "running passed run_passed",
  "running failed run_failed",
  "running failed run_dead_lettered",
  "running cancelled run_cancelled",
  "sleeping queued run_transitioned",
  "sleeping cancelled run_cancelled",
  "waiting-human-review queued run_transitioned",
  "waiting-human-review cancelled run_cancelled",
  "passed queued run_reset",
  "failed queued run_reset",
  "cancelled queued run_reset",
];

/** What an ended run must have left behind, each query with the words for what it finds. */
const LEFT_OPEN: ReadonlyArray<readonly [what: string, query: string]> = [
  ["a signal is still waited for", `SELECT signal_name AS found FROM workflow_signals WHERE run_id = 'r1' AND status = 'waiting'`],
  ["a cancel request was not taken", `SELECT id AS found FROM workflow_signals WHERE run_id = 'r1' AND status = 'delivered' AND signal_name = '__cancel'`],
  ["a review is still pending", `SELECT gate_id AS found FROM approval_gates WHERE run_id = 'r1' AND status = 'pending'`],
  ["an entry is unfinished", `SELECT activity_name AS found FROM workflow_journal WHERE run_id = 'r1' AND finished_seq IS NULL AND status <> 'invalidated'`],
  ["an attempt or a child is still under way", `SELECT id AS found FROM run_activities WHERE run_id = 'r1' AND status IN ('scheduled', 'running')`],
  ["a child run goes on", `SELECT id AS found FROM factory_runs WHERE parent_run_id = 'r1' AND status NOT IN ('passed', 'failed', 'cancelled', 'terminated')`],
  ["a worker still holds it", `SELECT leased_by_worker AS found FROM factory_runs WHERE id = 'r1' AND leased_by_worker IS NOT NULL`],
  [
    "the run and the ledger count different costs",
    `SELECT CAST(r.cost_millicents AS TEXT) AS found FROM factory_runs r WHERE r.id = 'r1'
       AND r.cost_millicents <> (SELECT COALESCE(SUM(millicents), 0) FROM spend_entries WHERE run_id = 'r1')`,
  ],
  [
    "an attempt was not closed once",
    `SELECT a.id AS found FROM run_activities a WHERE a.run_id = 'r1' AND a.activity_kind = 'attempt' AND 1 <>
       (SELECT COUNT(*) FROM factory_events e WHERE e.run_id = 'r1' AND e.event_type = 'run_attempt_closed'
          AND json_extract(e.payload_json, '$.attempt') = a.attempt)`,
  ],
];

const audit = (): ReadonlyArray<string> => {
  const moves = rows(
    Transition,
    `SELECT event_type, json_extract(payload_json, '$.fromStatus') AS fromStatus, json_extract(payload_json, '$.toStatus') AS toStatus
       FROM factory_events WHERE run_id = 'r1' AND json_extract(payload_json, '$.toStatus') IS NOT NULL ORDER BY rowid`,
  );
  const missing = [...moves.map(({ fromStatus }) => fromStatus), t.runRow("r1").status].flatMap((status, move) => {
    const before = moves[move - 1]?.toStatus ?? "queued";
    return before === status ? [] : [`the run was ${before} and then ${status} without an event`];
  });
  return [
    ...missing,
    ...moves
      .map(({ fromStatus, toStatus, event_type }) => `${fromStatus} ${toStatus} ${event_type}`)
      .filter((move) => !MOVES.includes(move))
      .map((move) => `the run moved in a way it may not: ${move}`),
    ...LEFT_OPEN.flatMap(([what, query]) => rows(Schema.Struct({ found: Schema.String }), query).map(({ found }) => `${what}: ${found}`)),
  ];
};

const Paid = Schema.Struct({ all: Schema.Number, kept: Schema.Number });
/** All that the run paid, and what of it was for the work that its journal has at the end. */
const PAID = `SELECT COALESCE(SUM(s.millicents), 0) AS "all", COALESCE(SUM(CASE WHEN j.id IS NOT NULL THEN s.millicents END), 0) AS kept
  FROM spend_entries s LEFT JOIN workflow_journal j
    ON j.run_id = s.run_id AND s.id = 'spd_r1_a' || j.attempt || '_' || j.activity_name AND j.status <> 'invalidated' AND json_extract(j.result_json, '$.ok')
  WHERE s.run_id = 'r1'`;

/** The events of a run tell what its work cost for as long as anybody asks. As long as there is a journal, it has to say the same. */
const costs = Effect.gen(function* () {
  const { byArm } = yield* readEconomics(t.db.orm, { factoryId: "trial" });
  const { making, rework, scrap, stopped, open } = TotalsSum.combineAll(byArm.values()).lines;
  const told = [making, rework, scrap, stopped, open].map(({ known }) => Option.getOrElse(known.billed, () => 0)).join();
  const [{ all, kept } = { all: 0, kept: 0 }] = rows(Paid, PAID);
  const { status } = t.runRow("r1");
  const right = (status === "passed" ? [kept, all - kept, 0, 0, 0] : status === "cancelled" ? [0, 0, 0, all, 0] : [0, 0, all, 0, 0]).join();
  return told === right ? [] : [`the run is ${status}, and making, rework, scrap, stopped and open cost ${told}, not ${right}`];
});

/** Calls that come too late, or from somebody they are not for. Answers with those that were taken all the same. */
const stray = Effect.gen(function* () {
  const status = yield* statusOf("r1");
  const refused = <A, E>(what: string, call: Effect.Effect<A, E>): Effect.Effect<ReadonlyArray<string>> =>
    Effect.match(call, { onFailure: () => [], onSuccess: () => [what] });
  const decided = rows(Schema.Struct({ id: Schema.String }), `SELECT id FROM approval_gates WHERE run_id = 'r1' AND status <> 'pending'`);
  const waits = (yield* t.deps.workflow.listPendingApprovals()).length > 0;
  const other = journalOf("r1", t.runRow("r1").attempts, "w9");
  const taken = [
    ...decided.map(({ id }) => refused("a second decision on a review", resolveApproval.run(t.deps, { approvalId: id, decision: "approved", reviewer: "bob" }))),
    ...(waits ? [] : [refused("an approval that no review waits for", sendRunSignal.run(t.deps, { runId: "r1", signalName: HUMAN_APPROVAL_SIGNAL, payloadJson: '{"decision":"approved"}' }))]),
    refused("a step of a worker that does not hold the run", other.startStep({ name: "stray", kind: "step" })),
    refused("the end from a worker that does not hold the run", other.finish({ outcome: { ok: true, value: null } })),
    ...(["completed", "failed", "cancelled"].includes(status)
      ? [
          refused("a signal to an ended run", t.send("r1", "stray", "x")),
          refused("a cancel request to an ended run", cancelRun.run(t.deps, { runId: "r1", actor: "bob" })),
        ]
      : []),
  ];
  return (yield* Effect.all(taken)).flat();
});

const Spent = Schema.Struct({ id: Schema.String, millicents: Schema.Number });

export const openHistory: OpenHistoryTrial = (rule) =>
  Effect.map(openTrial(rule), (trial) => ({
    ...trial,
    look: Effect.gen(function* () {
      const entries = (yield* t.entries("r1")).filter(({ status }) => status !== "forgotten");
      return {
        status: yield* statusOf("r1"),
        entries: entries.map(({ name, kind, startedSeq, finishedSeq, outcome }) => ({
          name,
          kind,
          startedSeq,
          finishedSeq: finishedSeq ?? undefined,
          outcome: outcome ?? undefined,
        })),
        pendingReviews: (yield* t.deps.workflow.listPendingApprovals()).flatMap(({ run_id, gate_id }) => (run_id === "r1" ? [gate_id] : [])),
      };
    }).pipe(Effect.orDie),
    stray: Effect.orDie(stray),
    audit: Effect.orDie(Effect.map(costs, (wrong) => [...audit(), ...wrong])),
    ledger: Effect.sync(
      () =>
        new Map(
          rows(Spent, `SELECT id, millicents FROM spend_entries WHERE run_id = 'r1'`).map(({ id, millicents }) => {
            const [, attempt = "", entry = ""] = /^spd_r1_a(\d+)_(.*)$/.exec(id) ?? [];
            return [`${attempt} ${entry}`, millicents] as const;
          }),
        ),
    ),
  }));
