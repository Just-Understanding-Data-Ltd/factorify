import { Schema } from "effect";
import { parseJsonSafe } from "../lib/format";
import { ENDED_WITHOUT_PASSING, spanStageStatus } from "./run-status";
import type { JournalRow, RunActivityRow, RunRow, RunSpanRow, SessionRow } from "./types";

export interface StageSpec {
  readonly id: string;
  readonly kind: string;
  readonly dependsOn?: ReadonlyArray<string>;
}

export interface DagNodeLayout {
  readonly id: string;
  readonly kind: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly status: "completed" | "running" | "failed" | "pending";
  readonly durationMs: number | null;
  readonly attempts: number;
  readonly sessionId: string | null;
  readonly isAgentStage: boolean;
}

export interface DagEdgeLayout {
  readonly from: string;
  readonly to: string;
  readonly path: string;
}

export const AGENT_STAGE_KINDS = new Set(["research", "generate", "code-agent", "eval", "agent"]);

const FactoryStagesSchema = Schema.Array(
  Schema.Struct({
    id: Schema.optionalKey(Schema.String),
    kind: Schema.optionalKey(Schema.String),
    dependsOn: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
);

/** The stages a factory declares: none for one backed by a typed workflow, whose runs show their own shape. */
export const declaredStageIds = (stagesJson: string): ReadonlyArray<string> =>
  parseJsonSafe(FactoryStagesSchema, stagesJson, []).map(({ id }, index) => id ?? `stage-${index + 1}`);

export const parseFactoryStages = (stagesJson: string | null | undefined): ReadonlyArray<StageSpec> => {
  const parsed = parseJsonSafe(FactoryStagesSchema, stagesJson, []);
  if (parsed.length === 0) {
    return [
      { id: "script", kind: "generate", dependsOn: [] },
      { id: "render", kind: "render", dependsOn: ["script"] },
      { id: "eval", kind: "eval", dependsOn: ["render"] },
      { id: "human-review", kind: "human-review", dependsOn: ["eval"] },
    ];
  }
  return parsed.map((s, idx) => ({
    id: s.id ?? `stage-${idx + 1}`,
    kind: s.kind ?? "activity",
    dependsOn: s.dependsOn ?? (idx > 0 ? [parsed[idx - 1]?.id ?? `stage-${idx}`] : []),
  }));
};

export const buildDagLayout = (params: {
  readonly run: RunRow;
  readonly stagesJson: string;
  readonly activities: ReadonlyArray<RunActivityRow>;
  readonly spans: ReadonlyArray<RunSpanRow>;
  readonly journal: ReadonlyArray<JournalRow>;
  readonly sessions: ReadonlyArray<SessionRow>;
}): { readonly nodes: ReadonlyArray<DagNodeLayout>; readonly edges: ReadonlyArray<DagEdgeLayout>; readonly width: number; readonly height: number } => {
  const stages = parseFactoryStages(params.stagesJson);
  const nodeW = 128;
  const nodeH = 56;
  const colGap = 24;
  const rowGap = 20;

  // Topological depth assignment
  const depthById = new Map<string, number>();
  const getDepth = (id: string, seen = new Set<string>()): number => {
    const cached = depthById.get(id);
    if (cached !== undefined) return cached;
    if (seen.has(id)) return 0;
    seen.add(id);
    const st = stages.find((s) => s.id === id);
    const deps = st?.dependsOn ?? [];
    const d = deps.length === 0 ? 0 : Math.max(...deps.map((dep) => getDepth(dep, seen) + 1));
    depthById.set(id, d);
    return d;
  };
  for (const s of stages) getDepth(s.id);

  const cols = new Map<number, Array<StageSpec>>();
  for (const s of stages) {
    const d = depthById.get(s.id) ?? 0;
    const list = cols.get(d) ?? [];
    list.push(s);
    cols.set(d, list);
  }

  const currentIdx = stages.findIndex((s) => s.id === params.run.current_stage);
  const nodes: Array<DagNodeLayout> = [];
  const byId = new Map<string, DagNodeLayout>();

  let maxCol = 0;
  let maxRows = 1;
  for (const [colIdx, list] of cols.entries()) {
    maxCol = Math.max(maxCol, colIdx);
    maxRows = Math.max(maxRows, list.length);
    list.forEach((st, rowIdx) => {
      const stageActs = params.activities.filter((a) => a.stage_id === st.id);
      const latestAct = stageActs.at(-1);
      const span = params.spans.find((sp) => sp.stage_id === st.id);
      const journalHit = params.journal.some((j) => j.activity_name === st.id && j.status === "completed");
      const sess = params.sessions.find((se) => se.stage_id === st.id) ?? null;
      const stIndex = stages.findIndex((x) => x.id === st.id);

      let status: DagNodeLayout["status"] = "pending";
      if (latestAct) {
        if (latestAct.status === "completed") status = "completed";
        else if (latestAct.status === "failed" || latestAct.status === "timed_out") status = "failed";
        else if (latestAct.status === "running" || latestAct.status === "scheduled") status = "running";
      } else if (span) {
        status = spanStageStatus(span.status);
      } else if (journalHit || params.run.status === "passed" || (currentIdx >= 0 && stIndex < currentIdx)) {
        status = "completed";
      } else if (st.id === params.run.current_stage) {
        status = ENDED_WITHOUT_PASSING.has(params.run.status) ? "failed" : "running";
      }

      const layout: DagNodeLayout = {
        id: st.id,
        kind: st.kind,
        x: 16 + colIdx * (nodeW + colGap),
        y: 16 + rowIdx * (nodeH + rowGap),
        w: nodeW,
        h: nodeH,
        status,
        durationMs: latestAct?.duration_ms ?? span?.duration_ms ?? null,
        attempts: Math.max(stageActs.length, span ? 1 : 0),
        sessionId: latestAct?.session_id ?? span?.session_id ?? sess?.session_id ?? null,
        isAgentStage: AGENT_STAGE_KINDS.has(st.kind) || Boolean(sess),
      };
      nodes.push(layout);
      byId.set(st.id, layout);
    });
  }

  const edges: Array<DagEdgeLayout> = [];
  for (const st of stages) {
    const toNode = byId.get(st.id);
    if (!toNode) continue;
    for (const dep of st.dependsOn ?? []) {
      const fromNode = byId.get(dep);
      if (!fromNode) continue;
      const x1 = fromNode.x + fromNode.w;
      const y1 = fromNode.y + fromNode.h / 2;
      const x2 = toNode.x;
      const y2 = toNode.y + toNode.h / 2;
      const cx = (x1 + x2) / 2;
      edges.push({
        from: dep,
        to: st.id,
        path: `M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}`,
      });
    }
  }

  return {
    nodes,
    edges,
    width: Math.max(360, 32 + (maxCol + 1) * nodeW + maxCol * colGap),
    height: Math.max(92, 32 + maxRows * nodeH + Math.max(0, maxRows - 1) * rowGap),
  };
};
