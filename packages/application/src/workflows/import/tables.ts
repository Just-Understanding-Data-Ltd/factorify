/** What becomes of each table of another control plane's database when its work is brought into this one. */
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import type { StoredRow } from "@domains/factory-runs";
import { controlPlaneSchema as t } from "../../platform/db/schema";

/** What a person calls its rows: one of them, and more than one where an "s" is not enough. */
type Noun = readonly [one: string, many?: string];

type Taking =
  /** With the run that a column names. A row that names none, or one that is nowhere, is taken unless its own id is here. */
  | { readonly take: "with_run"; readonly run: string }
  /** Unless its own id is here. */
  | { readonly take: "once" }
  /** When there is none of that name here. Else ours stays, and one that differs in more than `aside` is named, but not one that is only what its vertical gave. */
  | { readonly take: "unless_here"; readonly aside: ReadonlyArray<string>; readonly arrives?: StoredRow; readonly asGiven?: (row: StoredRow) => boolean }
  /** With the row of `parent` that a column names. */
  | { readonly take: "with_parent"; readonly parent: SQLiteTable; readonly column: string }
  | { readonly take: "never"; readonly why: string };

export type Decision = Taking & { readonly table: SQLiteTable; readonly noun: Noun };

const withRun = (table: SQLiteTable, noun: Noun, run = "run_id"): Decision => ({ table, noun, take: "with_run", run });
const unlessHere = (
  table: SQLiteTable,
  noun: Noun,
  { aside = [], ...more }: Partial<Omit<Extract<Taking, { readonly take: "unless_here" }>, "take">> = {},
): Decision => ({ table, noun, take: "unless_here", aside: ["updated_at", ...aside], ...more });
const never = (table: SQLiteTable, noun: Noun, why: string): Decision => ({ table, noun, take: "never", why });

/** In the order they are taken in: a table comes after the one that its rows are taken with. */
export const TABLES: ReadonlyArray<Decision> = [
  withRun(t.factoryRuns, ["run"], "id"),
  withRun(t.runActivities, ["attempt or activity", "attempts and activities"]),
  withRun(t.workflowJournal, ["journal entry", "journal entries"]),
  withRun(t.approvalGates, ["review"]),
  withRun(t.workflowSignals, ["signal"]),
  withRun(t.runSpans, ["span"]),
  withRun(t.runMetrics, ["metric"]),
  // One that a run of ours has too stays behind, and is named (rows.ts).
  withRun(t.runExternalRefs, ["external ref"]),
  withRun(t.runEnrichments, ["enrichment"]),
  withRun(t.artifacts, ["file record"]),
  withRun(t.evalResults, ["score"]),
  withRun(t.runComparisons, ["comparison"], "a_run_id"),
  withRun(t.annotations, ["annotation"]),
  withRun(t.agentSessions, ["agent session"]),
  withRun(t.agentMessages, ["agent message"]),
  withRun(t.agentStreamItems, ["stream item"]),
  withRun(t.factoryEvents, ["event"]),
  withRun(t.spendEntries, ["spend entry", "spend entries"]),
  withRun(t.stepUsage, ["usage record"]),
  withRun(t.runClosings, ["closing record"]),
  { table: t.auditLog, noun: ["audit entry", "audit entries"], take: "once" },

  unlessHere(t.factories, ["factory", "factories"]),
  unlessHere(t.rubrics, ["rubric"]),
  // One that both have gets what the other's runs counted for it (rows.ts).
  unlessHere(t.banditArms, ["arm"], { aside: ["id", "trials", "successes", "reward_sum", "total_cost_millicents"] }),
  // What is left aside is how much room each has found for itself.
  unlessHere(t.queues, ["queue"], {
    aside: ["cwnd", "ssthresh", "rtt_ewma_ms", "consecutive_failures", "last_failure_sig", "healthy_streak", "shrunk_at", "last_signal"],
  }),
  unlessHere(t.reviewSettings, ["factory's review settings", "factories' review settings"], {
    aside: ["plugin_config_json"],
    asGiven: ({ config_json, plugin_config_json }) => config_json === plugin_config_json,
  }),
  unlessHere(t.workflowViews, ["factory's page layout", "factories' page layouts"]),
  // A factory that is stopped there stays stopped here, or its queued runs would start. One that is stopped here too keeps our stop (rows.ts).
  { table: t.factoryStops, noun: ["stop of a factory", "stops of factories"], take: "once" },
  // Whether a person keeps it away. What is left aside is how far it had come.
  unlessHere(t.supervisors, ["supervisor"], { aside: ["first_seen_at", "next_look_at", "launch_id", "not_started"] }),
  // Schedules and webhooks arrive paused: the other control plane may be started again, and then both would start the runs.
  unlessHere(t.workflowSchedules, ["schedule"], {
    aside: ["status", "next_run_at", "last_run_at", "last_run_id", "total_runs", "skipped_runs", "buffered_pending", "last_error"],
    arrives: { status: "paused" },
  }),
  unlessHere(t.webhookTriggers, ["webhook"], {
    aside: ["enabled", "total_deliveries", "matched_deliveries", "last_delivery_at"],
    arrives: { enabled: false },
  }),
  // Only these tell that a delivery which its sender repeats has been seen.
  { table: t.webhookDeliveries, noun: ["webhook delivery", "webhook deliveries"], take: "with_parent", parent: t.webhookTriggers, column: "trigger_id" },
  unlessHere(t.benchmarkSuites, ["benchmark suite"]),
  { table: t.benchmarkCases, noun: ["benchmark case"], take: "with_parent", parent: t.benchmarkSuites, column: "suite_id" },
  { table: t.benchmarkRuns, noun: ["benchmark run"], take: "with_parent", parent: t.benchmarkSuites, column: "suite_id" },

  never(t.providerCredentials, ["provider sign-in or key", "provider sign-ins and keys"], "keys are encrypted for the other control plane, and sign-ins are on its machines"),
  never(t.providerOAuthFlows, ["sign-in under way", "sign-ins under way"], "nothing is there to finish them"),
  never(t.service_accounts, ["access token"], "whoever has one was let in there, not here"),
  never(t.workers, ["worker"], "a worker registers when it starts with the address of this control plane"),
  never(t.agents, ["agent account"], "workers report them"),
  never(t.alerts, ["alert"], "they are about the other control plane"),
  // A budget that a workspace has here stays: it is what this control plane was told to hold.
  unlessHere(t.workspaceBudgets, ["workspace budget"]),
  never(t.outboundWebhooks, ["outbound webhook"], "their secrets are encrypted for the other control plane, which may still be telling them"),
  never(t.outboundWebhookDeliveries, ["outbound webhook delivery", "outbound webhook deliveries"], "they were for the webhooks of the other control plane"),
  never(t.outboundWebhookCursor, ["place in the event log", "places in the event log"], "it is a place in the other control plane's log"),
];
