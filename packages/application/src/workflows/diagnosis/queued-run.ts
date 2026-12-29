/** What keeps a queued run from being claimed, by the rules that the claim itself follows. */
import { Effect } from "effect";
import type { FactorifyConfig } from "@factorify/config";
import { listProviderIds } from "@domains/agents";
import { attemptsUsed, endedAttempts, type FactoryRunRow } from "@domains/factory-runs";
import { queueFor, type Worker } from "@domains/hosts";
import { attempt } from "@factorify/runtime";
import { AT_RESERVE, isAtReserveSignature, NO_ROOM } from "@factorify/sdk/protocol";
import { agentCapability } from "@factorify/sdk/settings";
import { claimLimits } from "../claim-rules";
import type { ClaimExplanation } from "../dispatch";
import { queueRules } from "../queue-limit";
import type { Finding } from "../../platform/schemas-diagnosis";
import type { ControlPlaneDeps } from "../../platform/use-case";
import { counted, duration, errorText, listed, loweredBy, sentence, START_WORKER, whySlowed } from "../../platform/words";
import { BRING_WORKFLOW, factoryStopped, heldByWorkspace, isDraining, lastHeardFrom, layerFailed, nameOf, NAMED, reachedDailyCap, resumeQueue, spentQueue, WHY_THEY_FAIL, workflowsOf } from "./parts";

const retry = (deps: Pick<ControlPlaneDeps, "db">, run: FactoryRunRow, retryAt: string, config: FactorifyConfig, now: number) =>
  attempt("read the attempts of a run", (): Finding => {
    const attempts = endedAttempts(deps.db.orm, run.id);
    const last = attempts.at(-1);
    const { errorSignature: signature, paid = false } = last?.failure ?? {};
    const { used, noRoomSince } = attemptsUsed(deps.db.orm, run.id, { at: new Date(now).toISOString() });
    if (signature !== undefined && isAtReserveSignature(signature)) {
      const provider = signature.slice(AT_RESERVE.length);
      const text = `It waits until more than the reserve of ${provider} is left, because stop_at_reserve in config.toml keeps that. The run looks again in ${duration(Date.parse(retryAt) - now)}. That uses up none of its tries.`;
      const before = attempts.map(({ failure }) => failure?.errorSignature === signature).lastIndexOf(false);
      const since = attempts[before + 1]?.endedAt;
      return { code: "provider_at_reserve", text, ...(since === undefined ? {} : { since }), until: retryAt };
    }
    if (noRoomSince !== undefined && signature?.startsWith(NO_ROOM) && !paid) {
      const since = new Date(noRoomSince).toISOString();
      const said = errorText(last?.failure?.errorMessage, signature);
      const text = `It waits for ${signature.slice(NO_ROOM.length)} to have room again. It has had none for ${duration(now - noRoomSince)}. The run asks again in ${duration(Date.parse(retryAt) - now)}. For a day, that uses up none of its tries. The last answer: ${sentence(said)}`;
      return { code: "provider_full", text, since, until: retryAt };
    }
    const ended =
      last?.outcome === "requeued"
        ? `ended when its worker, ${last.workerId ?? "unknown"}, went away`
        : `failed: ${errorText(last?.failure?.errorMessage ?? run.last_error ?? undefined, signature)}`;
    const step = run.current_stage === "" ? "" : ` at "${run.current_stage}"`;
    const number = `attempt ${used + 1} of ${config.retry.maxAttempts}${step}`;
    const wait = duration(Date.parse(retryAt) - now);
    return { code: "retry_waits", text: `It tries again in ${wait}: ${number}. ${sentence(`The last one ${ended}`)}`, until: retryAt };
  });

const queue = Effect.fnUntraced(function* (
  { dispatch }: Pick<ControlPlaneDeps, "dispatch">,
  queueId: string,
  refusal: NonNullable<ClaimExplanation["queue"]>,
  config: FactorifyConfig,
  now: number,
) {
  const its = `Its queue "${queueId}"`;
  switch (refusal.reason) {
    case "missing":
      return { code: "queue_missing", text: `${its} does not exist.`, todo: `Create it: pnpm factorify cp queues.create --id ${queueId} --maxConcurrency 4` } satisfies Finding;
    case "paused":
      return { code: "queue_paused", text: `${its} is paused.`, todo: resumeQueue(queueId) } satisfies Finding;
    case "draining":
      return { code: "queue_draining", text: `${its} is draining: it starts nothing new.`, todo: resumeQueue(queueId) } satisfies Finding;
    case "spent":
      return spentQueue(its, queueId, refusal, now);
    case "full": {
      const rules = queueRules(config);
      const row = (yield* dispatch.listQueues(rules)).find(({ id }) => id === queueId);
      const slowed = row && whySlowed(row, rules.repeatedFailures);
      if (slowed) return { code: "queue_slowed", text: `${its} takes one run at a time, and one runs now: ${slowed}`, todo: WHY_THEY_FAIL } satisfies Finding;
      const lowered = row?.last_signal ? `, and was last lowered by ${loweredBy(row.last_signal)}` : "";
      const adapts = row?.adapting && row.limit < row.max_concurrency ? ` That limit adapts, up to ${row.max_concurrency}${lowered}.` : "";
      return { code: "queue_full", text: `${its} is full: it runs ${refusal.running} of at most ${refusal.limit}.${adapts}` } satisfies Finding;
    }
  }
});

/** That its next step asks an agent that nobody set up, so no worker can ever have it. */
const noProvider = ({ db }: Pick<ControlPlaneDeps, "db">, run: FactoryRunRow, needs: ReadonlyArray<string>) =>
  attempt("read which providers there are", (): Finding | undefined => {
    const prefix = agentCapability("");
    const asked = needs.flatMap((need) => (need.startsWith(prefix) ? [need.slice(prefix.length)] : []));
    const ids = asked.length === 0 ? [] : listProviderIds(db.orm);
    const unknown = asked.find((id) => !ids.includes(id));
    return unknown === undefined
      ? undefined
      : {
          code: "no_provider",
          text: `Its next step, "${run.current_stage}", asks "${unknown}", and no provider has that id. There are: ${listed(ids)}.`,
          todo: "Correct the instanceId in the workflow or its arm, or add a provider with that id on the workbench's Providers page.",
        };
  });

/** What keeps the workers from it, or nothing when one of them could take it. */
const workers = (run: FactoryRunRow, why: ClaimExplanation, workflow: string, registered: ReadonlyArray<Worker>, now: number): ReadonlyArray<Finding> => {
  const each = why.workers.flatMap(({ workerId, stop, lack }) => {
    const worker = registered.find(({ worker_id }) => worker_id === workerId);
    return worker ? [{ worker, name: nameOf(worker), stop, lack }] : [];
  });
  if (each.length === 0) {
    const gone = registered.slice(0, NAMED).map((worker) => ` ${nameOf(worker)} ${lastHeardFrom(worker, now)}.`);
    return [{ code: "no_worker", text: `No worker is online.${gone.join("")}`, todo: `Start one: ${START_WORKER}` }];
  }
  const able = each.filter(({ lack }) => lack === undefined);
  if (able.length === 0) {
    const behind = each.flatMap(({ name, lack }) => (lack?.reason === "old_code" ? [name] : []));
    if (behind.length > 0) {
      return [
        {
          code: "old_code",
          text: `It is to show that the last change of its code holds, so it goes only to a worker with that change. The code from before is still on: ${listed(behind, NAMED)}.`,
          todo: "Bring the code up to date there, and start the worker again.",
        },
      ];
    }
    const lacking = each.flatMap(({ name, lack }) => (lack?.reason === "capabilities" ? [{ name, missing: lack.missing }] : []));
    if (lacking.length > 0) {
      const lacks = lacking.map(({ name, missing }) => `${name} lacks ${listed(missing)}`);
      const has = why.needs.length === 1 ? "it" : why.needs.length === 2 ? "both" : "all of them";
      const agents = why.needs.some((need) => need.startsWith("agent:")) ? " It offers an agent whose program is on its PATH and whose provider is on." : "";
      return [
        {
          code: "lacks_capability",
          text: `Its next step, "${run.current_stage}", needs ${listed(why.needs)}. No online worker that has ${workflow} has ${has}: ${listed(lacks, NAMED)}.`,
          todo: `Start a worker that has ${workflow} and offers ${listed(why.needs)}.${agents}`,
        },
      ];
    }
    const unready = layerFailed(each.map(({ worker }) => worker), workflow);
    if (unready) return [unready];
    const offers = each.map(({ name, worker }) => {
      const has = workflowsOf(worker);
      return `${name} has ${has.length === 0 ? "none" : listed(has, NAMED)}`;
    });
    return [
      {
        code: "no_workflow",
        text: `No online worker has ${workflow}. ${offers.slice(0, NAMED).join("; ")}.`,
        todo: BRING_WORKFLOW,
      },
    ];
  }
  const kept = able.map(({ worker, name, stop }): Finding | undefined => {
    if (stop?.reason === "full") return { code: "worker_full", text: `${name} holds as many runs as it takes: ${stop.holds} of ${stop.atMost}.` };
    if (stop !== undefined) return { code: "worker_draining", ...isDraining(worker) };
    const full = why.needs.flatMap((need) => queueFor(worker.load?.queues ?? [], need) ?? []).find(({ running, limit }) => running >= limit);
    return full && { code: "no_room", text: `${name} has no room for its next step, "${run.current_stage}": ${full.name} runs ${full.running} of at most ${full.limit} there.` };
  });
  return kept.includes(undefined) ? [] : kept.flatMap((finding) => finding ?? []);
};

/** That its last attempt was cut short by a worker that was stopped, which a reader would otherwise take for a failure. */
const handedBack = (deps: Pick<ControlPlaneDeps, "db">, run: FactoryRunRow) =>
  attempt("read how the last attempt of a run ended", (): ReadonlyArray<Finding> => {
    const last = endedAttempts(deps.db.orm, run.id).at(-1);
    if (last?.outcome !== "released") return [];
    const step = run.current_stage === "" ? "" : ` at "${run.current_stage}"`;
    return [{ code: "handed_back", text: `Its worker, ${last.workerId ?? "unknown"}, stopped and gave it back${step}. That does not count as a try.` }];
  });

/** Everything that keeps a queued run from being claimed now. */
export const queuedRun = Effect.fnUntraced(function* (
  deps: Pick<ControlPlaneDeps, "db" | "configStore" | "dispatch">,
  run: FactoryRunRow,
  registered: ReadonlyArray<Worker>,
  now: number,
) {
  const config = deps.configStore.getConfig();
  const asking = registered.filter(({ status }) => status !== "offline").map(({ worker_id }) => worker_id);
  const why = yield* deps.dispatch.explainClaim(run, asking, { ...claimLimits(config), now: new Date(now) });
  if (why.workflow === undefined) {
    const todo = `Queue its input again, and cancel this one: pnpm factorify cancel ${run.id}`;
    return [{ code: "made_of_stages", text: "It was made of stages, from before workflows. Nothing can carry it out any more.", todo }] satisfies ReadonlyArray<Finding>;
  }
  const unknown = yield* noProvider(deps, run, why.needs);
  const findings: ReadonlyArray<Finding> = [
    ...(why.stopped ? [factoryStopped("Its factory", why.stopped, now)] : []),
    ...(why.dailyCap ? [reachedDailyCap(why.dailyCap, now)] : []),
    ...(why.queue ? [yield* queue(deps, run.queue_id, why.queue, config, now)] : []),
    ...(why.workspace && run.workspace_id !== null ? [heldByWorkspace(run.workspace_id, why.workspace, now)] : []),
    ...(unknown ? [unknown] : workers(run, why, why.workflow, registered, now)),
    ...(why.retryAt === undefined ? [] : [yield* retry(deps, run, why.retryAt, config, now)]),
    ...(why.ahead > 0 ? [{ code: "queued_behind", text: `${counted(why.ahead, "run is", "runs are")} ahead of it.` }] : []),
  ];
  return [...(yield* handedBack(deps, run)), ...(findings.length > 0 ? findings : [{ code: "next_in_line", text: "Nothing is in its way: the next worker that asks for work takes it." }])];
});
