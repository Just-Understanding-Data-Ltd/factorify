import { parseFactoryStages } from "./dag-layout";
import { spanStageStatus } from "./run-status";
import type {
  ChildWorkflowNode,
  FactoryEventRow,
  RunActivityRow,
  RunSpanRow,
  SessionRow,
  WorkflowHierarchyData,
} from "./types";

export interface CompactActivityGroup {
  readonly id: string;
  readonly stageId: string;
  readonly name: string;
  readonly category: "activity" | "agent" | "child_workflow" | "approval" | "timer";
  readonly status: string;
  readonly attempt: number;
  readonly totalAttempts: number;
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
  readonly attemptsList: ReadonlyArray<RunActivityRow>;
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

export interface TimelineBar {
  readonly id: string;
  readonly stageId: string;
  readonly label: string;
  readonly category: string;
  readonly status: string;
  readonly leftPct: number;
  readonly widthPct: number;
  readonly durationMs: number;
  readonly sessionId: string | null;
  readonly childRunId: string | null;
}

const mapCategory = (raw: string): CompactActivityGroup["category"] => {
  if (raw === "child_workflow") return "child_workflow";
  if (raw === "agent" || raw === "code-agent" || raw === "generate" || raw === "research" || raw === "eval") return "agent";
  if (raw === "approval" || raw === "human-review") return "approval";
  if (raw === "timer") return "timer";
  return "activity";
};

export const buildCompactGroups = (data: WorkflowHierarchyData): ReadonlyArray<CompactActivityGroup> => {
  const groups: Array<CompactActivityGroup> = [];
  const seenStages = new Set<string>();

  // 1. Primary source: durable run_activities grouped by (stage_id, activity_name)
  const actBuckets = new Map<string, Array<RunActivityRow>>();
  for (const act of data.activities) {
    const key = `${act.stage_id}::${act.activity_name}`;
    const list = actBuckets.get(key) ?? [];
    list.push(act);
    actBuckets.set(key, list);
    seenStages.add(act.stage_id);
  }

  for (const [key, list] of actBuckets.entries()) {
    const [first] = list;
    const latest = list.at(-1);
    if (!first || !latest) continue;
    const sess = latest.session_id ?? data.sessions.find((s) => s.stage_id === latest.stage_id)?.session_id ?? null;
    groups.push({
      id: `grp_${key}`,
      stageId: latest.stage_id,
      name: latest.activity_name,
      category: mapCategory(latest.activity_kind),
      status: latest.status,
      attempt: latest.attempt,
      totalAttempts: list.length,
      workerId: latest.worker_id,
      sessionId: sess,
      childRunId: latest.child_run_id,
      startedAt: first.started_at ?? first.scheduled_at,
      completedAt: latest.completed_at,
      durationMs: latest.duration_ms ?? 0,
      costMillicents: list.reduce((sum, a) => sum + (a.cost_millicents ?? 0), 0),
      inputJson: latest.input_json,
      outputJson: latest.output_json,
      failureJson: latest.failure_json,
      attemptsList: list,
    });
  }

  // 2. Fallback synthesis from run_spans for runs that predate run_activities
  for (const sp of data.spans) {
    if (seenStages.has(sp.stage_id)) continue;
    seenStages.add(sp.stage_id);
    const sess = sp.session_id ?? data.sessions.find((s) => s.stage_id === sp.stage_id)?.session_id ?? null;
    groups.push({
      id: `span_${sp.id}`,
      stageId: sp.stage_id,
      name: sp.stage_id,
      category: mapCategory(sp.stage_kind),
      status: spanStageStatus(sp.status),
      attempt: 1,
      totalAttempts: 1,
      workerId: sp.worker_id,
      sessionId: sess,
      childRunId: null,
      startedAt: sp.started_at,
      completedAt: sp.ended_at,
      durationMs: sp.duration_ms,
      costMillicents: sp.cost_millicents,
      inputJson: sp.metadata_json,
      outputJson: null,
      failureJson: spanStageStatus(sp.status) === "failed" ? sp.metadata_json : null,
      attemptsList: [],
    });
  }

  // 3. Fallback synthesis for direct child sub-workflows if not already listed
  const listedChildIds = new Set(groups.map((g) => g.childRunId).filter(Boolean));
  const addChildNodes = (nodes: ReadonlyArray<ChildWorkflowNode>) => {
    for (const c of nodes) {
      if (!listedChildIds.has(c.id)) {
        groups.push({
          id: `child_${c.id}`,
          stageId: c.parent_stage_id ?? "sub-workflow",
          name: `subworkflow:${c.factory_id}`,
          category: "child_workflow",
          status: c.status === "passed" ? "completed" : c.status,
          attempt: Math.max(1, c.attempts),
          totalAttempts: Math.max(1, c.attempts),
          workerId: null,
          sessionId: null,
          childRunId: c.id,
          startedAt: c.created_at,
          completedAt: c.updated_at,
          durationMs: Math.max(0, Date.parse(c.updated_at) - Date.parse(c.created_at)),
          costMillicents: c.cost_millicents,
          inputJson: JSON.stringify({ childRunId: c.id, title: c.title, factoryId: c.factory_id }),
          outputJson: null,
          failureJson: null,
          attemptsList: [],
        });
      }
    }
  };
  addChildNodes(data.childrenTree);

  // 4. Fallback synthesis from factory stagesJson for historical runs predating run_activities/run_spans
  if (groups.length === 0) {
    const stages = parseFactoryStages(data.stagesJson);
    const curIdx = stages.findIndex((s) => s.id === data.run.current_stage);
    const baseMs = Date.parse(data.run.created_at) || Date.now();
    stages.forEach((st, idx) => {
      const done = data.run.status === "passed" || (curIdx >= 0 && idx < curIdx);
      const active = st.id === data.run.current_stage && !done;
      const status = done
        ? "completed"
        : active
          ? data.run.status === "failed"
            ? "failed"
            : "running"
          : "scheduled";
      const sess = data.sessions.find((s) => s.stage_id === st.id)?.session_id ?? null;
      const startedIso = new Date(baseMs + idx * 1000).toISOString();
      groups.push({
        id: `stage_${st.id}`,
        stageId: st.id,
        name: st.id,
        category: mapCategory(st.kind),
        status,
        attempt: 1,
        totalAttempts: 1,
        workerId: data.run.leased_by_worker,
        sessionId: sess,
        childRunId: null,
        startedAt: startedIso,
        completedAt: done ? data.run.updated_at : null,
        durationMs: done ? 1000 : 0,
        costMillicents: idx === 0 ? data.run.cost_millicents : 0,
        inputJson: JSON.stringify({
          stage: st.id,
          kind: st.kind,
          dependsOn: st.dependsOn,
          inheritedFrom: "Workflow Input (see Input and Results above)",
        }),
        outputJson: done
          ? JSON.stringify({
              stage: st.id,
              status: "completed",
              ...(st.id === data.run.current_stage && data.run.rubric_score !== null
                ? { rubricScore: data.run.rubric_score }
                : {}),
            })
          : null,
        failureJson: status === "failed" ? JSON.stringify({ error: data.run.last_error }) : null,
        attemptsList: [],
      });
    });
  }

  return groups.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
};

const barLabel = ({ name, stageId }: TimelineItem): string => (name === stageId ? name : `${name} (${stageId})`);

export const buildTimelineBars = (
  groups: ReadonlyArray<TimelineItem>,
  collapseIdle: boolean,
): ReadonlyArray<TimelineBar> => {
  if (groups.length === 0) return [];
  if (collapseIdle) {
    const totalMs = Math.max(1, groups.reduce((s, g) => s + Math.max(50, g.durationMs), 0));
    let cursor = 0;
    return groups.map((g) => {
      const dur = Math.max(50, g.durationMs);
      const leftPct = (cursor / totalMs) * 100;
      const widthPct = Math.max(4, (dur / totalMs) * 100);
      cursor += dur;
      return {
        id: g.id,
        stageId: g.stageId,
        label: barLabel(g),
        category: g.category,
        status: g.status,
        leftPct,
        widthPct: Math.min(100 - leftPct, widthPct),
        durationMs: g.durationMs,
        sessionId: g.sessionId,
        childRunId: g.childRunId,
      };
    });
  }

  const spans = groups.map((g) => {
    const start = Date.parse(g.startedAt) || 0;
    const end = g.completedAt ? Date.parse(g.completedAt) : start + Math.max(250, g.durationMs);
    return { g, start, end: Number.isFinite(end) ? end : start + 250 };
  });
  const minT = Math.min(...spans.map((s) => s.start));
  const totalSpan = Math.max(1000, Math.max(...spans.map((s) => s.end)) - minT);

  return spans.map(({ g, start, end }) => {
    const leftPct = Math.max(0, Math.min(96, ((start - minT) / totalSpan) * 100));
    const widthPct = Math.max(3, Math.min(100 - leftPct, ((end - start) / totalSpan) * 100));
    return {
      id: g.id,
      stageId: g.stageId,
      label: barLabel(g),
      category: g.category,
      status: g.status,
      leftPct,
      widthPct,
      durationMs: g.durationMs,
      sessionId: g.sessionId,
      childRunId: g.childRunId,
    };
  });
};

export const flattenChildWorkflows = (
  nodes: ReadonlyArray<ChildWorkflowNode>,
): ReadonlyArray<ChildWorkflowNode> => {
  const out: Array<ChildWorkflowNode> = [];
  const walk = (list: ReadonlyArray<ChildWorkflowNode>) => {
    for (const n of list) {
      out.push(n);
      if (n.children.length > 0) walk(n.children);
    }
  };
  walk(nodes);
  return out;
};

export const countPendingActivities = (groups: ReadonlyArray<CompactActivityGroup>): ReadonlyArray<CompactActivityGroup> =>
  groups.filter((g) => g.status === "scheduled" || g.status === "running");

export const filterEventsByQuery = (
  events: ReadonlyArray<FactoryEventRow>,
  search: string,
  sortDesc: boolean,
): ReadonlyArray<FactoryEventRow> => {
  const q = search.trim().toLowerCase();
  const filtered = q
    ? events.filter(
        (e) =>
          e.event_type.toLowerCase().includes(q) ||
          (e.stage_id ?? "").toLowerCase().includes(q) ||
          e.actor.toLowerCase().includes(q) ||
          e.payload_json.toLowerCase().includes(q),
      )
    : [...events];
  return sortDesc ? [...filtered].reverse() : filtered;
};

export const findSessionForStage = (
  sessions: ReadonlyArray<SessionRow>,
  stageId: string,
): SessionRow | null => sessions.find((s) => s.stage_id === stageId) ?? sessions[0] ?? null;

export const findSpanForStage = (
  spans: ReadonlyArray<RunSpanRow>,
  stageId: string,
): RunSpanRow | null => spans.find((s) => s.stage_id === stageId) ?? null;
