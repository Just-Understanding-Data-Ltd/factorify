/** What the top of a run's page says of the run, in words. */
import { counted, isTerminalRunStatus, readJsonPath, type WorkflowDetailViewConfig } from "@factorify/application/control-plane/schemas";
import { PROVIDER_CATALOG } from "@factorify/provider-registry/catalog";
import { isNote, passes } from "@factorify/sdk/protocol";
import { Schema } from "effect";
import { answererName, whyNot } from "../../lib/arm-agents";
import { fmtDateTime, fmtDuration, fmtNumber, fmtUsd, parseJsonSafe } from "../../lib/format";
import { currentEntries } from "../../lib/run-entries";
import { RUN_WAITING_FOR_HUMAN, stepWords, workedMs } from "../../lib/run-status";
import type { WorkflowHierarchyData } from "../../lib/types";

/** One thing to know of a run. */
interface RunFact {
  readonly label: string;
  readonly value: string;
  /** What else there is to say of it. */
  readonly more?: string;
  /** What the figure means, for who points at it. */
  readonly hint?: string;
  readonly isGood?: boolean;
}

/** What there is to say beside a run's status: why it ended without a result, or the step it is at. */
export const besideStatus = ({ run, workflowRun }: Pick<WorkflowHierarchyData, "run" | "workflowRun">): string | null => {
  if (run.status === "passed" || run.status === RUN_WAITING_FOR_HUMAN) return null;
  if (isTerminalRunStatus(run.status)) return run.last_error;
  const begun = currentEntries(workflowRun?.entries ?? []).filter(({ name }) => !isNote(name));
  return stepWords({ current_stage: run.current_stage, step_count: begun.length });
};

/** When a worker first took a run up, how long workers had it in the attempts that are over, and since when one has it now. */
const workOn = (activities: WorkflowHierarchyData["activities"]) => {
  const attempts = activities.filter(({ activity_kind: kind }) => kind === "attempt");
  const took = attempts.flatMap(({ duration_ms: ms }) => (ms === null ? [] : [ms]));
  return {
    began: attempts[0]?.started_at ?? null,
    worked_ms: took.length === 0 ? null : took.reduce((sum, ms) => sum + ms, 0),
    working_since: attempts.filter(({ completed_at: ended }) => ended === null).at(-1)?.started_at ?? null,
  };
};

/** What a run scored, with what it lacks to pass. A score just below the mark is not rounded up to it. */
const scoreOf = ({ rubric_score: score, blocker_count, pass_threshold: mark }: WorkflowHierarchyData["run"]): RunFact | null => {
  if (score === null) return null;
  const blockers = blocker_count ?? 0;
  const lacks = [...(score < mark ? [`${mark} to pass`] : []), ...(blockers > 0 ? [counted(blockers, "blocker")] : [])];
  const reachesIt = score < mark && Math.round(score * 10) / 10 >= mark;
  return {
    label: "Score",
    value: `${fmtNumber(reachesIt ? Math.floor(score * 10) / 10 : score)} out of 100`,
    isGood: passes({ score, blockers }, mark),
    ...(lacks.length === 0 ? {} : { more: lacks.join(", ") }),
  };
};

/** What a run cost, as far as anybody knows. What a provider named no price for was not free. */
const costOf = (millicents: number, unpriced: ReadonlyArray<string>): RunFact => {
  const label = "Cost";
  if (unpriced.length === 0) return { label, value: fmtUsd(millicents) };
  const who = unpriced.map((provider) => PROVIDER_CATALOG.find(({ id }) => id === provider)?.displayName ?? provider).join(" and ");
  return { label, value: millicents > 0 ? `At least ${fmtUsd(millicents)}` : "Not known", more: unpriced.length === 1 ? `${who} does not say what its work costs` : `${who} do not say what their work costs` };
};

/** Which agents a fallback answered for, and why. Nothing when each was who it was meant to be. */
const fallbackOf = (answers: NonNullable<WorkflowHierarchyData["answers"]>): RunFact | null => {
  const others = answers.filter(({ fellBack }) => fellBack);
  if (others.length === 0) return null;
  const said = others.map(({ agent, used, requested, because = "" }) => ({
    who: `${agent === undefined ? "" : `${agent}: `}${answererName(used)}`,
    why: `${answererName(requested)} ${whyNot(because)}`,
  }));
  const each = (words: ReadonlyArray<string>) => [...new Set(words)].join(", ");
  return { label: "Fallback", value: each(said.map(({ who }) => who)), more: each(said.map(({ why }) => why)), hint: "Another model than the one meant to answered, so this run counts for an arm of its own" };
};

/** Which model each agent was set up with. Who did answer is another matter: see `fallbackOf`. */
const modelsOf = (agents: NonNullable<WorkflowHierarchyData["agents"]>): RunFact | null => {
  if (agents.length === 0) return null;
  const others = [...new Set(agents.flatMap(({ fallbacks = [] }) => fallbacks.map(answererName)))];
  return {
    label: agents.length === 1 ? "Model" : "Models",
    value: agents.map((choice) => `${choice.agent === undefined ? "" : `${choice.agent}: `}${answererName(choice)}`).join(", "),
    ...(others.length === 0 ? {} : { more: `When there is no room left: ${others.join(", ")}` }),
    hint: "What the run was set up with when it was made",
  };
};

/** What a person wants to know of a run, the first things first, and then the fields of its input that its factory's page names. */
export const runFacts = (
  { run, agents = [], answers = [], activities, factoryName, armSlug, unpricedProviders = [] }: Pick<WorkflowHierarchyData, "run" | "agents" | "answers" | "activities" | "factoryName" | "armSlug" | "unpricedProviders">,
  fields: WorkflowDetailViewConfig["customMetadataFields"],
): ReadonlyArray<RunFact> => {
  const work = workOn(activities);
  // The worker that has a run says so again and again, and the last time that it did is all that is known here.
  const worked = workedMs(work, Date.parse(run.updated_at));
  const began = work.began ?? (run.attempts > 0 ? run.created_at : null);
  const arm = armSlug ?? run.counted_arm_id ?? (run.arm_id === "default" ? null : run.arm_id);
  const manifest = parseJsonSafe(Schema.Json, run.manifest_json, null);
  const facts: ReadonlyArray<RunFact | null> = [
    worked === null
      ? null
      : { label: "Time taken", value: `${fmtDuration(worked)}${work.working_since === null ? "" : " so far"}`, hint: "How long it was worked on, without its waits" },
    costOf(run.cost_millicents, unpricedProviders),
    scoreOf(run),
    arm === null ? null : { label: "Arm", value: arm, ...(run.arm_reward == null ? {} : { more: `Earned it ${run.arm_reward.toFixed(2)} of 1` }) },
    modelsOf(agents),
    fallbackOf(answers),
    { label: "Factory", value: factoryName ?? run.factory_id },
    run.workspace_id ? { label: "Workspace", value: run.workspace_id } : null,
    began === null ? { label: "Queued", value: fmtDateTime(run.created_at) } : { label: "Started", value: fmtDateTime(began) },
    ...fields.map(({ label, jsonPath }): RunFact | null => {
      const value = readJsonPath(manifest, jsonPath) ?? null;
      return value === null ? null : { label, value: typeof value === "object" ? JSON.stringify(value) : String(value) };
    }),
  ];
  return facts.flatMap((fact) => fact ?? []);
};
