import { describe, expect, it } from "vitest";
import type { RunActivityRow } from "../../lib/types";
import { entry, olderRunData, runRow } from "../../testing/fixtures";
import { buildCompactGroups, buildTimelineBars, entryTimelineItems, flattenChildWorkflows } from "./workflow-history";

const draft: RunActivityRow = {
  id: "act_1",
  run_id: "run_1",
  stage_id: "generate",
  activity_name: "generate-script",
  activity_kind: "agent",
  attempt: 1,
  status: "failed",
  worker_id: "worker-1",
  session_id: "ses_1",
  child_run_id: null,
  idempotency_key: null,
  scheduled_at: "2026-12-21T07:00:01Z",
  started_at: "2026-12-21T07:00:02Z",
  completed_at: "2026-12-21T07:00:05Z",
  duration_ms: 3000,
  input_json: "{}",
  output_json: null,
  failure_json: '{"error":"retry"}',
  cost_millicents: 400,
  created_at: "2026-12-21T07:00:01Z",
  updated_at: "2026-12-21T07:00:05Z",
};
const sampleHierarchy = olderRunData({ cost_millicents: 1200 }, {
  childrenTree: [{ ...runRow({ id: "run_child_1", parent_run_id: "run_1", parent_stage_id: "generate", depth: 1 }), children: [] }],
  activities: [
    draft,
    { ...draft, id: "act_2", attempt: 2, status: "completed", output_json: '{"ok":true}', failure_json: null, cost_millicents: 800, started_at: "2026-12-21T07:00:07Z", completed_at: "2026-12-21T07:00:15Z", duration_ms: 8000 },
  ],
});

describe("what a run did", () => {
  it("groups multi-attempt activities and includes child runs in the activities and timeline of a run from before workflows", () => {
    const groups = buildCompactGroups(sampleHierarchy);
    expect(groups.length).toBe(2);
    const gen = groups.find((g) => g.stageId === "generate" && g.category === "agent");
    expect(gen?.totalAttempts).toBe(2);
    expect(gen?.status).toBe("completed");
    expect(gen?.costMillicents).toBe(1200);

    const bars = buildTimelineBars(groups, true);
    expect(bars.length).toBe(2);
    expect(flattenChildWorkflows(sampleHierarchy.childrenTree).length).toBe(1);
  });

  it("puts each entry on the timeline once, under its own name", () => {
    const bars = buildTimelineBars(entryTimelineItems([entry("draft-1", 1, 3), entry("draft-1", 0, 1, { status: "forgotten" }), entry("judge-1", 4, 5)]), false);
    expect(bars.map(({ label }) => label)).toEqual(["draft-1", "judge-1"]);
  });

  // A review that a run had waited for all day once looked as if it had been over at once.
  it("draws what is not over up to the end", () => {
    const bars = buildTimelineBars(entryTimelineItems([entry("draft", 0, 5), entry("approve", 5, null, { kind: "review", status: "waiting" }), entry("cover", 6, 10)]), false);
    expect(bars.map(({ leftPct, widthPct }) => [leftPct, widthPct])).toEqual([[0, 50], [50, 50], [60, 40]]);
  });
});
