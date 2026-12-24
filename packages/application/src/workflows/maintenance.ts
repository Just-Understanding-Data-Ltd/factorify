/**
 * The control plane's periodic work, with the clock injected: the schedule ticker and the
 * maintenance sweep. The server only runs them on timers.
 */
import { Cause, Clock, type Duration, Effect, Schedule } from "effect";
import { pruneClosedRunHistory, timeOutExpiredRuns } from "@domains/factory-runs";
import { sweepProposals } from "./gepa";
import { superviseFactories } from "./supervision/launching";
import type { ControlPlaneError } from "../platform/schemas";
import type { ControlPlaneDeps } from "../platform/use-case";

/**
 * Fire every due schedule as of `now` and announce what each firing recorded in its transaction
 * (INV-DISPATCH-020, 021).
 */
export const tickSchedules = (
  deps: Pick<ControlPlaneDeps, "schedules" | "configStore" | "instrumentation" | "bus">,
  now: Date,
) =>
  Effect.gen(function* () {
    const outcomes = yield* deps.schedules.tickDueSchedules(now, deps.configStore.getConfig().schedules.catchUpWindowSec);
    for (const o of outcomes) {
      for (const event of o.events) deps.instrumentation.announce(event);
      deps.bus.emit("schedule.triggered", {
        scheduleId: o.scheduleId,
        outcome: o.outcome,
        createdCount: o.createdRunIds.length,
      });
    }
    return outcomes;
  });

/**
 * Tick schedules every `every`, for as long as it runs. Each tick reads the time afresh from the
 * Effect clock, so a test drives it with TestClock.
 */
export const runScheduleTicker = (
  deps: Parameters<typeof tickSchedules>[0],
  every: Duration.Input = "5 seconds",
) =>
  Effect.gen(function* () {
    const now = new Date(yield* Clock.currentTimeMillis);
    yield* tickSchedules(deps, now).pipe(
      Effect.catchCause((cause) => Effect.logWarning("Schedule tick failed", Cause.pretty(cause))),
    );
  }).pipe(Effect.repeat(Schedule.spaced(every)));

/** One periodic sweep. Each runs on its own: a failing sweep is logged and the next still runs. */
type MaintenanceSweep = (deps: ControlPlaneDeps, now: Date) => Effect.Effect<void, ControlPlaneError>;

/**
 * Take runs off workers whose heartbeat or lease lapsed, requeueing them after the retry backoff,
 * dead-lettering them at the attempt limit, or cancelling them when a cancel request is pending.
 */
const reclaimStaleWorkers: MaintenanceSweep = (deps, now) =>
  Effect.gen(function* () {
    const { workers, retry } = deps.configStore.getConfig();
    const r = yield* deps.dispatch.reclaimStaleWorkers({ ttlSec: workers.leaseReclaimTtlSec, retry, now });
    // Each released run's transition and attempt events committed with the reclaim.
    for (const event of r.events) deps.instrumentation.announce(event);
    if (r.offlineWorkers.length > 0 || r.reclaimedRuns > 0 || r.deadLetteredRuns > 0 || r.cancelledRuns > 0) {
      yield* deps.instrumentation.emit({
        eventType: "worker_reclaimed",
        actor: "system:reaper",
        payload: {
          offlineCount: r.offlineWorkers.length,
          reclaimedRuns: r.reclaimedRuns,
          deadLetteredRuns: r.deadLetteredRuns,
          cancelledRuns: r.cancelledRuns,
        },
      });
    }
    if (r.offlineWorkers.length > 0 || r.reclaimedRuns > 0) {
      deps.bus.emit("worker.reclaimed", { offlineCount: r.offlineWorkers.length, reclaimedRuns: r.reclaimedRuns });
    }
  });

/** Wake runs whose durable sleep has ended. */
const wakeDueDurableClocks: MaintenanceSweep = (deps, now) =>
  deps.workflow.wakeDueClocks({ now: now.toISOString() }).pipe(
    Effect.map(({ events }) => {
      for (const event of events) deps.instrumentation.announce(event);
    }),
  );

const RUN_TIMEOUT_BATCH_SIZE = 100;

/**
 * End runs whose opt-in execution timeout has passed as timed_out, closing their activities and the
 * runs below them in the same transaction (INV-DUR-010), and announce what it recorded.
 */
const timeOutOverdueRuns: MaintenanceSweep = (deps, now) =>
  Effect.gen(function* () {
    const { events } = yield* timeOutExpiredRuns(deps.db.orm, { now, batchSize: RUN_TIMEOUT_BATCH_SIZE });
    for (const event of events) deps.instrumentation.announce(event);
  });

/** Fail OAuth sign-ins nobody finished, so reads can show them without writing. */
const expireStaleOAuthFlows: MaintenanceSweep = (deps) =>
  deps.providerCredentials.expireStaleOAuthFlows();

const RETENTION_EVERY_MS = 86_400_000;
const RETENTION_BATCH_SIZE = 200;
/** After a jump ahead of at least this much the clock is believed once it has stayed there for so long. */
const CLOCK_SETTLED_MS = 3_600_000;
const CLOCK_JUMP_MS = 2 * RETENTION_EVERY_MS;

/**
 * Once a day, prune the history of runs closed longer than the configured period
 * (INV-DISPATCH-024). Each pass is recorded as a `run_history_pruned` event, and the last one
 * decides when the next is due, so a restart does not prune again.
 *
 * A machine may start with its clock years ahead, and then everything looks old enough. So an event has
 * to be there from the last two days, but from more than an hour ago (INV-DISPATCH-057). The daily pass is
 * one itself. After two days in which nothing was recorded, pruning waits for an hour from the first event.
 */
const pruneClosedRunHistoryDaily: MaintenanceSweep = (deps, now) =>
  Effect.gen(function* () {
    /** When the last event was recorded, of those that are at least `ago` old. One dated later than now is from a clock that was ahead. */
    const lastEvent = (ago: number, eventTypes?: ReadonlyArray<string>) =>
      Effect.map(
        deps.instrumentation.listEventsKeyset({ upTo: new Date(now.getTime() - ago).toISOString(), limit: 1, ...(eventTypes ? { eventTypes } : {}) }),
        ({ events: [event] }) => (event === undefined ? 0 : Date.parse(event.occurred_at)),
      );
    if ((yield* lastEvent(0, ["run_history_pruned"])) > now.getTime() - RETENTION_EVERY_MS) return;
    if ((yield* lastEvent(CLOCK_SETTLED_MS)) <= now.getTime() - CLOCK_JUMP_MS) return;
    const retainDays = deps.configStore.getConfig().retention.closedRunHistoryDays;
    const { prunedRuns, deleted } = yield* pruneClosedRunHistory(deps.db.orm, {
      now,
      retainDays,
      batchSize: RETENTION_BATCH_SIZE,
    });
    yield* deps.instrumentation.emit({
      eventType: "run_history_pruned",
      actor: "system:retention",
      occurredAt: now.toISOString(),
      payload: { retainDays, prunedRuns, ...deleted },
    });
  });

/** Every periodic sweep, in the order the maintenance pass runs them. Add a sweep with one line. */
const MAINTENANCE_SWEEPS: ReadonlyArray<readonly [string, MaintenanceSweep]> = [
  ["reclaim stale workers", reclaimStaleWorkers],
  ["wake due durable clocks", wakeDueDurableClocks],
  ["expire stale OAuth sign-ins", expireStaleOAuthFlows],
  ["prune closed-run history", pruneClosedRunHistoryDaily],
  ["time out overdue runs", timeOutOverdueRuns],
  ["GEPA proposals", sweepProposals],
  ["supervisors", superviseFactories],
];

/** Run every periodic sweep as of `now`. The server calls it on each heartbeat interval. */
export const sweepControlPlane = (deps: ControlPlaneDeps, now: Date): Effect.Effect<void> =>
  Effect.forEach(
    MAINTENANCE_SWEEPS,
    ([name, sweep]) =>
      sweep(deps, now).pipe(
        Effect.catchCause((cause) => Effect.logWarning(`Maintenance sweep "${name}" failed`, Cause.pretty(cause))),
      ),
    { discard: true },
  );
