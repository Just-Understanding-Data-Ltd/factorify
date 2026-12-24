import type { RunEntry } from "@factorify/sdk/protocol";
import { rowsMatching } from "../../lib/data-table-utils";
import { runDurationMs, spanStatus } from "../../lib/run-status";
import { currentEntries, entryDurationMs, entryKey } from "../../lib/run-entries";
import type { ChildWorkflowNode, FactoryEventRow, RunActivityRow, WorkflowHierarchyData } from "../../lib/types";

export interface CompactActivityGroup {
  readonly id: string;
  readonly stageId: string;
  readonly name: string;
  readonly category: "activity" | "agent" | "child_workflow" | "approval" | "timer";
  readonly status: string;
  readonly attempt: number;
  readonly totalAttempts: number;
  /** One of its attempts failed, and it was tried again. */
  readonly isAfterFailure: boolean;
  readonly workerId: string | null;
  readonly sessionId: string | null;
  readonly childRunId: string | null;
  readonly startedAt: string;
  readonly completedAt: string | null;
  readonly durationMs: number;
  readonly costMillicents: number;
  readonly inputJson: string;
  readonly outputJson: string | null;
  readonly failureJson: string | null;
}

/** What the timeline needs of anything it draws a bar for. */
export interface TimelineItem {
  readonly id: string;
  readonly stageId: string;
  readonly name: string;
  readonly category: string;
  readonly status: string;
  readonly startedAt: string;
  readonly completedAt: string | null;
  readonly durationMs: number;
  readonly sessionId: string | null;
  readonly childRunId: string | null;
}

interface TimelineBar {
  readonly item: TimelineItem;
  readonly label: string;
  readonly leftPct: number;
  readonly widthPct: number;
}

const mapCategory = (raw: string): CompactActivityGroup["category"] => {
  if (raw === "child_workflow") return "child_workflow";
  if (raw === "agent" || raw === "code-agent" || raw === "generate" || raw === "research" || raw === "eval") return "agent";
  if (raw === "approval" || raw === "human-review") return "approval";
  if (raw === "timer") return "timer";
  return "activity";
};

/** Whether it failed, or was lost with its worker. */
const hasFailed = ({ status }: RunActivityRow): boolean => status === "failed" || status === "timed_out";

/** The attempts of a run that failed. One that stopped for a review, or for another worker, did not. */
export const failedAttempts = (activities: ReadonlyArray<RunActivityRow>): ReadonlySet<number> =>
  new Set(activities.filter((activity) => activity.activity_kind === "attempt" && hasFailed(activity)).map(({ attempt }) => attempt));

/** What a run from before workflows did: its activities, its spans and its child runs. Such a run has no entries. */
export const buildCompactGroups = (data: WorkflowHierarchyData): ReadonlyArray<CompactActivityGroup> => {
  const groups: Array<CompactActivityGroup> = [];
  const sessionOf = (stageId: string): string | null => data.sessions.find((s) => s.stage_id === stageId)?.session_id ?? null;

  const attemptsOf = new Map<string, Array<RunActivityRow>>();
  for (const act of data.activities) {
    const key = `${act.stage_id}::${act.activity_name}`;
    const attempts = attemptsOf.get(key) ?? [];
    attempts.push(act);
    attemptsOf.set(key, attempts);
  }
  for (const [key, attempts] of attemptsOf) {
    const [first] = attempts;
    const latest = attempts.at(-1);
    if (!first || !latest) continue;
    groups.push({
      id: `grp_${key}`,
      stageId: latest.stage_id,
      name: latest.activity_name,
      category: mapCategory(latest.activity_kind),
      status: latest.status,
      attempt: latest.attempt,
      totalAttempts: attempts.length,
      isAfterFailure: attempts.slice(0, -1).some(hasFailed),
      workerId: latest.worker_id,
      sessionId: latest.session_id ?? sessionOf(latest.stage_id),
      childRunId: latest.child_run_id,
      startedAt: first.started_at ?? first.scheduled_at,
      completedAt: latest.completed_at,
      durationMs: latest.duration_ms ?? 0,
      costMillicents: attempts.reduce((sum, a) => sum + a.cost_millicents, 0),
      inputJson: latest.input_json,
      outputJson: latest.output_json,
      failureJson: latest.failure_json,
    });
  }

  // The oldest runs have spans and no activities.
  const seen = new Set(data.activities.map((act) => act.stage_id));
  for (const sp of data.spans) {
    if (seen.has(sp.stage_id)) continue;
    seen.add(sp.stage_id);
    const status = spanStatus(sp.status);
    groups.push({
      id: `span_${sp.id}`,
      stageId: sp.stage_id,
      name: sp.stage_id,
      category: mapCategory(sp.stage_kind),
      status,
      attempt: 1,
      totalAttempts: 1,
      isAfterFailure: false,
      workerId: sp.worker_id,
      sessionId: sp.session_id ?? sessionOf(sp.stage_id),
      childRunId: null,
      startedAt: sp.started_at,
      completedAt: sp.ended_at,
      durationMs: sp.duration_ms,
      costMillicents: sp.cost_millicents,
      inputJson: sp.metadata_json,
      outputJson: null,
      failureJson: status === "failed" ? sp.metadata_json : null,
    });
  }

  const listedChildIds = new Set(groups.map((g) => g.childRunId));
  for (const child of data.childrenTree) {
    if (listedChildIds.has(child.id)) continue;
    const attempts = Math.max(1, child.attempts);
    groups.push({
      id: `child_${child.id}`,
      stageId: child.parent_stage_id ?? "sub-workflow",
      name: `subworkflow:${child.factory_id}`,
      category: "child_workflow",
      status: child.status === "passed" ? "completed" : child.status,
      attempt: attempts,
      totalAttempts: attempts,
      isAfterFailure: false,
      workerId: null,
      sessionId: null,
      childRunId: child.id,
      startedAt: child.created_at,
      completedAt: child.updated_at,
      durationMs: runDurationMs(child),
      costMillicents: child.cost_millicents,
      inputJson: JSON.stringify({ childRunId: child.id, title: child.title, factoryId: child.factory_id }),
      outputJson: null,
      failureJson: null,
    });
  }

  return groups.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
};

export const entryTimelineItems = (entries: ReadonlyArray<RunEntry>): ReadonlyArray<TimelineItem> =>
  currentEntries(entries).map((entry) => ({
    id: entryKey(entry),
    stageId: entry.name,
    name: entry.name,
    category: entry.kind,
    status: entry.status,
    startedAt: entry.startedAt,
    completedAt: entry.finishedAt,
    durationMs: entryDurationMs(entry) ?? 0,
    sessionId: null,
    childRunId: entry.childRunId,
  }));

const barOf = (item: TimelineItem, leftPct: number, widthPct: number): TimelineBar => ({
  item,
  label: item.name === item.stageId ? item.name : `${item.name} (${item.stageId})`,
  leftPct,
  widthPct,
});

export const buildTimelineBars = (items: ReadonlyArray<TimelineItem>, collapseIdle: boolean): ReadonlyArray<TimelineBar> => {
  if (items.length === 0) return [];
  if (collapseIdle) {
    const durations = items.map((item) => Math.max(50, item.durationMs));
    const totalMs = durations.reduce((sum, duration) => sum + duration, 0);
    let cursor = 0;
    return items.map((item, i) => {
      const duration = durations[i] ?? 0;
      const leftPct = (cursor / totalMs) * 100;
      cursor += duration;
      return barOf(item, leftPct, Math.min(100 - leftPct, Math.max(4, (duration / totalMs) * 100)));
    });
  }

  const spans = items.map((item) => {
    const start = Date.parse(item.startedAt) || 0;
    const end = item.completedAt ? Date.parse(item.completedAt) : start + Math.max(250, item.durationMs);
    return { item, start, end: Number.isFinite(end) ? end : start + 250 };
  });
  const minT = Math.min(...spans.map((s) => s.start));
  const totalSpan = Math.max(1000, Math.max(...spans.map((s) => s.end)) - minT);
  return spans.map(({ item, start, end }) => {
    const leftPct = Math.max(0, Math.min(96, ((start - minT) / totalSpan) * 100));
    const width = item.completedAt === null ? 100 : ((end - start) / totalSpan) * 100;
    return barOf(item, leftPct, Math.max(3, Math.min(100 - leftPct, width)));
  });
};

/** Every run below these, each before its own children. */
export const flattenChildWorkflows = (nodes: ReadonlyArray<ChildWorkflowNode>): ReadonlyArray<ChildWorkflowNode> =>
  nodes.flatMap((node) => [node, ...flattenChildWorkflows(node.children)]);

/** The events that `search` is said in, of a list that has the newest first. */
export const filterEventsByQuery = (events: ReadonlyArray<FactoryEventRow>, search: string, newestFirst: boolean): ReadonlyArray<FactoryEventRow> => {
  const found = rowsMatching(events, search, (event) => [event.event_type, event.stage_id, event.actor, event.payload_json]);
  return newestFirst ? found : [...found].reverse();
};
