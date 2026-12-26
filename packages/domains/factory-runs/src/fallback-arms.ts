/**
 * The arm that a run counts for. It is the one that was chosen for it, unless another model stood in for one that had no
 * room left: what came of it then says nothing of what its arm chose, and counts for an arm of its own. That one is made
 * from the first, with the models that stood in, and is there from the first such run on. No run is given it by itself until
 * a person makes it active.
 *
 * The domain of arms depends on this one, so its table is read and written here as SQL text. Everything here joins the caller's transaction.
 */
import { type ControlPlaneSqlite, newId, parseJsonObject } from "@factorify/runtime";
import { ARM_MARKS } from "@factorify/sdk/factory-settings";
import type { Answerer } from "@factorify/sdk/protocol";
import { choose, type NamedAgent, readArm } from "@factorify/sdk/settings";
import { eq, type SQL, sql } from "drizzle-orm";
import { Result, Schema } from "effect";
import { agentsOf } from "./run-agents";
import type { RunAnswer } from "./run-answers-schema";
import { factoryRuns } from "./schema";

/** What says who made such an arm, in its `optimizer`. */
const MADE_BY = "fallback";

/** The arm that a run counts for, by its id or its slug. */
export const countedArm = (run: Pick<typeof factoryRuns.$inferSelect, "arm_id" | "counted_arm_id">): string => run.counted_arm_id ?? run.arm_id;
export const countedArmSql: SQL<string> = sql`COALESCE(${factoryRuns.counted_arm_id}, ${factoryRuns.arm_id})`.mapWith(String);

/** A model as the name of an arm has it, with every setting, so that another setting is another arm: `agy/gemini:high`. */
const nameOf = ({ instanceId, model = "default", reasoning, options = {} }: Answerer): string => {
  const set = Object.entries(options)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([id, value]) => `${id}=${value}`);
  return [`${instanceId}/${model}`, ...(reasoning === undefined ? [] : [reasoning]), ...set].join(":");
};

/**
 * The settings of an arm in which these models answer for every agent that has one of them as a fallback. They follow from
 * the arm and the models alone, whichever of its agents a model stood in for first.
 */
const settingsWith = (parent: Schema.JsonObject, agents: ReadonlyArray<NamedAgent>, standIns: ReadonlySet<string>): string => {
  const own = Object.fromEntries(Object.entries(parent).filter(([name]) => !ARM_MARKS.some((mark) => mark === name)));
  const marks = { role: "explore", createdBy: MADE_BY };
  const standInFor = (agent?: NamedAgent): Answerer | undefined =>
    Result.getOrUndefined(choose(parent, agent ? { agent } : {}))?.fallbacks?.find((each) => standIns.has(nameOf(each)));
  if (agents.length === 0) {
    const { instanceId, model, reasoning } = standInFor() ?? {};
    const { provider: _, model: __, reasoning: ___, fallbacks: ____, ...rest } = own;
    return JSON.stringify(instanceId === undefined ? { ...own, ...marks } : { ...rest, provider: instanceId, model, reasoning, ...marks });
  }
  const set = Result.getOrUndefined(readArm(parent))?.agents ?? {};
  const changed = agents.flatMap((agent) => {
    const standIn = standInFor(agent);
    const instructions = set[agent.name]?.instructions;
    return standIn ? [[agent.name, { ...standIn, ...(instructions === undefined ? {} : { instructions }) }] as const] : [];
  });
  return JSON.stringify({ ...own, ...(changed.length === 0 ? {} : { agents: { ...set, ...Object.fromEntries(changed) } }), ...marks });
};

const ArmRows = Schema.Array(Schema.Struct({ id: Schema.String, slug: Schema.String, config_json: Schema.String }));
const armCalled = (db: ControlPlaneSqlite, factoryId: string, ref: string) =>
  Schema.decodeUnknownSync(ArmRows)(db.all(sql`SELECT id, slug, config_json FROM bandit_arms WHERE factory_id = ${factoryId} AND (id = ${ref} OR slug = ${ref})`))[0];

/** The arm of a factory for runs of the arm `armRef` in which these models stood in. Null for a run without an arm, which counts for none. */
const armWith = (db: ControlPlaneSqlite, { factoryId, armRef, standIns, at }: { readonly factoryId: string; readonly armRef: string; readonly standIns: ReadonlySet<string>; readonly at: string }): string | null => {
  const parent = armCalled(db, factoryId, armRef);
  if (!parent) return null;
  const slug = [parent.slug, ...[...standIns].sort()].join("+");
  const known = armCalled(db, factoryId, slug);
  if (known) return known.id;
  const id = newId("arm");
  const config = settingsWith(parseJsonObject(parent.config_json), agentsOf(db, factoryId), standIns);
  db.run(sql`INSERT INTO bandit_arms (id, factory_id, slug, status, parent_arm_id, optimizer, config_json, updated_at)
    VALUES (${id}, ${factoryId}, ${slug}, 'candidate', ${parent.id}, ${MADE_BY}, ${config}, ${at})`);
  return id;
};

/** Have a run that is under way count for the arm that goes with who answered it, and what it has cost so far with it. */
export const countForAnswers = (db: ControlPlaneSqlite, runId: string, answers: ReadonlyArray<RunAnswer>, at: string): void => {
  const { factory_id, arm_id, counted_arm_id, cost_millicents } = factoryRuns;
  const run = db.select({ factory_id, arm_id, counted_arm_id, cost_millicents }).from(factoryRuns).where(eq(factoryRuns.id, runId)).get();
  if (!run) return;
  const standIns = new Set(answers.filter(({ fellBack }) => fellBack).map(({ used }) => nameOf(used)));
  const counted = standIns.size === 0 ? null : armWith(db, { factoryId: run.factory_id, armRef: run.arm_id, standIns, at });
  if (counted === run.counted_arm_id) return;
  addToArm(db, run, "total_cost_millicents", -run.cost_millicents, at);
  addToArm(db, { ...run, counted_arm_id: counted }, "total_cost_millicents", run.cost_millicents, at);
  db.update(factoryRuns).set({ counted_arm_id: counted }).where(eq(factoryRuns.id, runId)).run();
};

/** Add to what the arm has that a run counts for. Old evidence fades, so there may be less than is taken away. */
export const addToArm = (
  db: ControlPlaneSqlite,
  run: Pick<typeof factoryRuns.$inferSelect, "factory_id" | "arm_id" | "counted_arm_id">,
  column: "trials" | "total_cost_millicents",
  more: number,
  at: string,
): void => {
  const [figure, arm] = [sql.identifier(column), countedArm(run)];
  db.run(sql`UPDATE bandit_arms SET ${figure} = MAX(0, ${figure} + ${more}), updated_at = ${at} WHERE factory_id = ${run.factory_id} AND (id = ${arm} OR slug = ${arm})`);
};
