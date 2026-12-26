/** What a run's page says first: what is made, how that stands, how long it took, what it cost and which arm made it. */
import { Head } from "effect/ui";
import { HtmlScene } from "effect/ui/html/testing";
import { Locator, Story } from "effect/ui/testing";
import { describe, expect, it } from "vitest";
import { fmtDateTime } from "../../lib/format";
import { openRun } from "../../lib/routes";
import type { WorkflowHierarchyData } from "../../lib/types";
import { button } from "../../testing";
import { article, attempt, entry, olderRunData, waitingRun, workflowRunData } from "../../testing/fixtures";
import { WorkflowDetailPage } from "./workflow-detail-page";

const { attr, inside, tag, text } = Locator;
const top = tag("header");
const facts = inside(top, tag("dl"));

describe("the top of a run's page", () => {
  const open = (data: WorkflowHierarchyData) => HtmlScene.start(WorkflowDetailPage, { runId: data.run.id }).loaded("hierarchy", data);

  it("says what is made, how it stands, how long it took, what it cost, how it scored and which arm made it", () => {
    const run = { status: "waiting-human-review", rubric_score: 92.5, blocker_count: 0, cost_millicents: 182_000, arm_id: "arm-1" };
    open({ ...workflowRunData(article, { run }), factoryName: "Weekly letter", armSlug: "warm-tone", activities: [attempt(1, "08:00", "08:20"), attempt(2, "11:00", "11:10")] })
      .expect(inside(top, tag("h1"))).toHaveText("How tides work")
      .expect(top).toHaveText(/How tides work\s*waiting for review/)
      .expect(facts).toHaveText(/^\s*Time taken\s*30m 0s\s*Cost\s*\$1\.82\s*Score\s*92\.5 out of 100\s*Arm\s*warm-tone\s*Factory\s*Weekly letter\s*Started/)
      .expect(inside(facts, text(fmtDateTime("2026-12-21T08:00:00Z")))).toExist();
  });

  it("says since when a run is queued that nobody has taken up, and how long the work took so far while a worker has it", () => {
    const queued = open(workflowRunData([], { run: { status: "queued", current_stage: "queued", attempts: 0 } }));
    queued.expect(top).toHaveText(/How tides work\s*queued\s*Cost/).expect(facts).toHaveText(new RegExp(`Queued\\s*${fmtDateTime("2026-12-21T07:00:00Z")}`)).expect(inside(facts, text("Time taken"))).toBeAbsent();
    const run = { current_stage: "draft", updated_at: "2026-12-21T09:05:00Z" };
    open({ ...workflowRunData([entry("facts", 1, 2), entry("draft", 3, null)], { run }), activities: [attempt(1, "08:00", "08:20"), attempt(2, "09:00", null)] })
      .expect(top).toHaveText(/running\s*Step 2: draft/)
      .expect(facts).toHaveText(/Time taken\s*25m 0s so far/);
  });

  // It said $0.00, as if the work had been free.
  it("says that it does not know the cost of what an agent gave no price for, and why", () => {
    const cost = (cost_millicents: number, ...unpricedProviders: ReadonlyArray<string>) => open({ ...workflowRunData(article, { run: { cost_millicents } }), unpricedProviders }).expect(facts);
    cost(0, "codex").toHaveText(/Cost\s*Not known\s*Codex \(OpenAI\) does not say what its work costs/);
    cost(120_000, "codex", "my-own").toHaveText(/Cost\s*At least \$1\.20\s*Codex \(OpenAI\) and my-own do not say what their work costs/);
    cost(0).toHaveText(/Cost\s*\$0\.00/);
  });

  // @spec INV-WF-166
  it("says which model answered instead of the one that was meant to, and why", () => {
    const [opus, gemini] = [{ instanceId: "claude", model: "opus" }, { instanceId: "agy", model: "gemini" }];
    const answered = (...answers: ReadonlyArray<object>) => open(workflowRunData([], { run: { answered_by_json: JSON.stringify(answers) } }));
    const own = { agent: "writer", requested: opus, used: opus, fellBack: false, questions: 2 };
    answered(own, { agent: "critic", requested: opus, used: gemini, fellBack: true, because: "provider_rate_limit_claude", questions: 1 }).expect(facts).toHaveText(/Fallback\s*critic: agy gemini\s*claude opus had no room left/);
    answered(own, { agent: "critic", requested: opus, used: gemini, fellBack: true, because: "provider_reserve_claude", questions: 1 }).expect(facts).toHaveText(/Fallback\s*critic: agy gemini\s*claude opus was down to its reserve/);
    answered(own).expect(inside(facts, text("Fallback"))).toBeAbsent();
  });

  // @spec INV-WF-170
  it("says which models a run was set up with, and nothing of a run that has none", () => {
    const [opus, gemini] = [{ instanceId: "claude", model: "opus" }, { instanceId: "agy", model: "gemini" }];
    const setUpWith = (...agents: ReadonlyArray<object>) => open(workflowRunData([], { run: { manifest_json: JSON.stringify({ agents }) } })).expect(facts);
    setUpWith({ agent: "writer", ...gemini }, { agent: "critic", ...opus, fallbacks: [gemini] }).toHaveText(/Models\s*writer: agy gemini, critic: claude opus\s*When there is no room left: agy gemini/);
    setUpWith(opus).toHaveText(/Model\s*claude opus\s*Factory/);
    open(workflowRunData([], { run: { manifest_json: "{}" } })).expect(inside(facts, text("Model"))).toBeAbsent();
  });

  it("says what a score lacks to pass", () => {
    const scored = (rubric_score: number, blocker_count: number) => open(workflowRunData([], { run: { rubric_score, blocker_count } }));
    scored(72, 0).expect(facts).toHaveText(/Score\s*72 out of 100\s*85 to pass/);
    scored(90, 2).expect(facts).toHaveText(/Score\s*90 out of 100\s*2 blockers/);
    // Rounded up, it would read as if it had passed.
    scored(84.96, 0).expect(facts).toHaveText(/Score\s*84\.9 out of 100\s*85 to pass/);
    scored(64.16, 0).expect(facts).toHaveText(/Score\s*64\.2 out of 100/);
  });

  it("says why a run ended without a result", () => {
    const ended = (status: string) => open(workflowRunData([entry("render", 1, 2, { status: "failed" })], { run: { status, current_stage: "render", last_error: "render: the disk is full" } }));
    ended("failed").expect(top).toHaveText(/failed\s*render: the disk is full/);
    ended("passed").expect(inside(top, text("the disk is full"))).toBeAbsent();
  });

  it("says what a run earned its arm, and names none for a run that was made without one", () => {
    open({ ...workflowRunData(article, { run: { status: "passed", arm_id: "arm-1", arm_reward: 0.625 } }), armSlug: "warm-tone" }).expect(facts).toHaveText(/Arm\s*warm-tone\s*Earned it 0\.63 of 1/);
    open(waitingRun).expect(inside(facts, text("Arm"))).toBeAbsent();
    // From a control plane that does not say what they are called.
    open(workflowRunData(article, { run: { arm_id: "arm-1" } })).expect(facts).toHaveText(/Arm\s*arm-1\s*Factory\s*articles/);
  });

  it("gives the browser's tab the title of the run, and its id until that is read", () => {
    const called = (title: string) => [Head.title(`${title} · Workflows · Factorify`)];
    expect(Story.head(HtmlScene.start(WorkflowDetailPage, { runId: "run_1" }).current)).toEqual(called("run_1"));
    expect(Story.head(open(waitingRun).current)).toEqual(called("How tides work"));
    expect(Story.head(open(workflowRunData([], { run: { title: "" } })).current)).toEqual(called("run_1"));
  });

  it("has each id to copy", () => {
    open(waitingRun).expect(inside(top, attr("title", /^Copy /))).toHaveCount(4);
    for (const id of ["run_1", "articles", "article@1", "default"]) open(waitingRun).expect(inside(top, attr("title", `Copy ${id}`))).toHaveText(new RegExp(id));
    open(olderRunData()).expect(inside(top, attr("title", /^Copy /))).toHaveCount(3);
  });

  it("leads to the run that made it, by its title", () => {
    const node = (id: string, title: string, depth: number) => ({ id, factory_id: "articles", title, status: "running", parent_stage_id: null, depth });
    open({ ...waitingRun, breadcrumb: [node("run_0", "A week of letters", 0), node("run_1", "How tides work", 1)] }).click(inside(top, button("A week of letters"))).expectHas(openRun("run_0"));
  });

  it("offers to send a signal until the run is over", () => {
    open(waitingRun).expect(button("Send a signal")).toExist();
    for (const status of ["passed", "failed", "cancelled"]) open(workflowRunData(article, { run: { status } })).expect(button("Send a signal")).toBeAbsent();
  });
});
