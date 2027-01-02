/** This machine, as the steps of one attempt at a typed workflow use it. */
import { mkdirSync, utimesSync } from "node:fs";
import { type ClaimSpendLimits, paidCallRefusal, runFolderPath } from "@factorify/application/control-plane/worker";
import { isRateLimitSignature } from "@factorify/media-core";
import { countsTowards } from "@factorify/provider-core/model";
import { StepError, type StepHost, type HostTools } from "@factorify/sdk";
import { type Answerer, standingSessionId, type StepUsage } from "@factorify/sdk/protocol";
import { agentCapability, choiceOf } from "@factorify/sdk/settings";
import { Effect } from "effect";
import { DEFAULT_AGENT_WORKSPACE_ROOT } from "./agent-bridge";
import type { ClaimedRun, ControlPlaneClient, ProviderLimitsView } from "./client";
import type { Spend, WorkerRuntimeConfig } from "./runtime-config";
import type { QueueKeeper } from "./queue-keeper";
import { mediaTool } from "./media";
import { labelMedia } from "./media-labels";
import type { SpendLedger } from "./spend-ledger";
import { askAgent, pruneFiles, publishFile, runCommand, type Work, type WorkSite } from "./step-work";
import { storeFolder } from "./store-folder";

/** How long one look at what is left of each provider's limits is kept during an attempt. */
const LIMITS_TTL_MS = 60_000;

const ensureRunFolder = (baseUrl: string, runId: string): Effect.Effect<string, StepError> =>
  Effect.suspend(() => {
    const folder = runFolderPath(DEFAULT_AGENT_WORKSPACE_ROOT, { controlPlaneUrl: baseUrl, runId });
    if (folder === undefined) return new StepError({ signature: "invalid_run_id", message: "Rejected unsafe run id on worker" });
    return Effect.try({
      try: () => {
        mkdirSync(folder, { recursive: true });
        // Used from here on: the sweep removes what nothing has touched for a week.
        const now = new Date();
        utimesSync(folder, now, now);
      },
      catch: (err) => new StepError({ signature: "no_folder", message: `Could not make the run's folder: ${String(err)}`, retryable: true }),
    }).pipe(Effect.as(folder));
  });

export const makeStepHost = (job: {
  readonly run: ClaimedRun;
  readonly client: ControlPlaneClient;
  readonly runtime: WorkerRuntimeConfig;
  readonly queues: QueueKeeper;
  readonly signal: AbortSignal;
  readonly spendLimits: ClaimSpendLimits | undefined;
  readonly ledger: SpendLedger;
  /** Called when a step has been given room, or refused it: what the worker has room for is known again. */
  readonly onPlaced: () => void;
  /** The first wait before a call to the control plane is tried again. */
  readonly retryBaseMs: number;
}): StepHost & {
  /** For when the attempt is over: it asks for no more room. */
  readonly end: () => void;
} => {
  const { run, client, runtime, queues, signal, spendLimits, ledger, onPlaced, retryBaseMs } = job;
  const { room: takeRoom, end } = queues.forRun();
  /** The worker queues this run's steps hold now, one entry for each hold. */
  const holding: Array<ReadonlyArray<string>> = [];
  /** Why the run may not pay for this call; undefined when it may. */
  const refusalOf = (call: Parameters<typeof paidCallRefusal>[1]): StepError | undefined => {
    const refusal = paidCallRefusal(ledger.limits(spendLimits), call);
    return refusal && new StepError({ signature: refusal.errorSignature, message: refusal.errorMessage, retryable: refusal.retryable });
  };
  const answering = new Set<string>();
  let cachedLimits: { readonly at: number; readonly providers: ReadonlyArray<ProviderLimitsView> } | undefined;
  const providerLimits = Effect.suspend(() => {
    if (cachedLimits && Date.now() - cachedLimits.at < LIMITS_TTL_MS) return Effect.succeed(cachedLimits.providers);
    return client.listProviderLimits().pipe(
      Effect.tap((providers) =>
        Effect.sync(() => {
          cachedLimits = { at: Date.now(), providers };
        }),
      ),
      Effect.orElseSucceed(() => cachedLimits?.providers ?? []),
    );
  });
  /** The reserve of who would answer, when no more than that is left of a limit that its model uses up. */
  const reserveLeft = (who: Answerer) =>
    Effect.map(providerLimits, (providers) => {
      const provider = providers.find(({ providerId }) => providerId === who.instanceId);
      const reserve = provider?.reserve;
      if (!reserve?.isKept || !provider?.remaining?.isCurrent) return undefined;
      const model = who.model ?? provider.defaultModel ?? undefined;
      const offered = provider.offered?.models ?? [];
      const isLow = provider.remaining.limits.some((limit) => countsTowards(limit, model, offered) && limit.remainingPct <= reserve.floorPct);
      return isLow ? reserve : undefined;
    });
  const isAtReserve = (who: Answerer): Effect.Effect<boolean> => Effect.map(reserveLeft(who), (reserve) => reserve !== undefined);
  const stopsAtReserve = (who: Answerer): Effect.Effect<boolean> => Effect.map(reserveLeft(who), (reserve) => reserve?.stops === true);

  const toolsFor = ({ name, needs, feedback, report, notes }: Parameters<StepHost["tools"]>[0], folder: string): HostTools => {
    const site: WorkSite = { run, stageId: name, holdsGpu: queues.takesGpu(needs), folder, client, runtime, signal, retryBaseMs };
    let asked = 0;
    const onRateLimit = () => queues.rateLimited(holding.flat());
    /** The bill of one piece of work. The ledger has it as it grows, and the step's report once it is final. */
    const openBill = () => {
      let kept: Spend = {};
      const keep = (spend: Spend): void => {
        const more = (spend.costMillicents ?? 0) - (kept.costMillicents ?? 0);
        // Less than nothing corrects an estimate that was noted before.
        if (more === 0 && spend.providerId === kept.providerId) return;
        ledger.add(name, { ...spend, costMillicents: more });
        kept = spend;
      };
      const close = (spend: Spend): Effect.Effect<void> => {
        const { costMillicents, providerId } = spend;
        if (costMillicents === undefined && providerId === undefined) return Effect.void;
        keep(spend);
        return report.addCost({ millicents: costMillicents ?? 0, providerId });
      };
      return { keep, close, cutShort: Effect.suspend(() => close(kept)) };
    };
    const record = (spend: Spend) => openBill().close(spend);
    const onUsed = (usage: StepUsage) => ledger.used(name, usage);
    /** Costs count whether or not the work succeeded. */
    const settle = <A>(work: Work<A>, record: (spend: Spend) => Effect.Effect<void>): Effect.Effect<A, StepError> => {
      if (work.ok) return Effect.as(record(work.spend), work.value);
      const { errorSignature, errorMessage, retryable } = work.failure;
      if (isRateLimitSignature(errorSignature)) onRateLimit();
      return Effect.andThen(
        record(work.failure),
        new StepError({ signature: errorSignature, message: errorMessage, ...(retryable ? { retryable } : {}) }),
      );
    };
    return {
      folder,
      addCost: ({ millicents, providerId }) => record({ costMillicents: millicents, providerId }),
      isAtReserve,
      stopsAtReserve,
      askAgent: ({ agent, instanceId, model, reasoning, options, prompt, cutOff, thread, standing, timeoutSec, tools, answerSchema }) =>
        Effect.suspend(() => {
          const capability = agentCapability(instanceId);
          if (!queues.has(capability)) {
            return new StepError({ signature: "agent_unavailable", message: `This worker cannot ask the agent "${instanceId}"`, needs: [capability] });
          }
          asked += 1;
          // ":" cannot be in a step's name, so no two questions of a run share a conversation.
          const sessionId = standing ? standingSessionId(run.id) : `${run.id}:${name}:${run.attempts}:${asked}`;
          const bill = openBill();
          return askAgent(standing ? { ...site, folder: standing.folder } : site, {
            prompt,
            cutOff,
            provider: instanceId,
            model,
            reasoning,
            options,
            thread,
            standing,
            timeoutSec,
            tools,
            answerSchema,
            sessionId,
            spendLimits: ledger.limits(spendLimits),
            onSpend: bill.keep,
            onNoPrice: ledger.namedNoPrice,
            onUsed,
            answering,
          }).pipe(
            Effect.onInterrupt(() => bill.cutShort),
            Effect.tap((work) => (work.ok ? report.setSession(work.value.sessionId) : Effect.void)),
            Effect.flatMap((work) => settle(work, bill.close)),
          );
        }).pipe(
          Effect.map(({ text, sessionId, turn, choice }) => ({ text, thread: { ...choiceOf({ ...choice, agent }), sessionId, turn } })),
        ),
      runCommand: ({ command, stdin, timeoutSec, hungAfterSec, spends }) =>
        Effect.suspend(() => {
          const refusal = spends === undefined ? undefined : refusalOf({ providerId: spends, estimatedMillicents: 1 });
          if (refusal) return refusal;
          return Effect.flatMap(runCommand(site, { command, stdin, timeoutSec, hungAfterSec, spends, onCutShort: record, onUsed }), (work) => settle(work, record));
        }),
      generateMedia: mediaTool({ runtime, run, client, step: name, folder, feedback, notes, refusalOf, ledger, onRateLimit }),
      publishFile: (path) =>
        Effect.flatMap(publishFile(site, path), (work) => settle(work, record)).pipe(Effect.tap((artifact) => labelMedia(site, path, artifact))),
      pruneFiles: (keepUris) => Effect.flatMap(pruneFiles(site, keepUris), (work) => settle(work, record)),
      storeFolder: (asked) => storeFolder({ r2: runtime.r2, stepFolder: folder }, asked),
    };
  };

  return {
    end,
    takeRoom: (needs, { wait }) =>
      takeRoom(needs, wait).pipe(
        Effect.tap((room) => {
          onPlaced();
          if (room === "elsewhere") return Effect.void;
          // A list of its own, so that two holds of the same queues are told apart.
          const held = [...needs];
          return Effect.acquireRelease(
            Effect.sync(() => holding.push(held)),
            () => Effect.sync(() => holding.splice(holding.indexOf(held), 1)),
          );
        }),
      ),
    tools: (step) =>
      Effect.suspend(() => {
        ledger.known(step.runSpentMillicents, step.spendLimit, step.unpriced);
        return Effect.map(ensureRunFolder(client.baseUrl, run.id), (folder) => toolsFor(step, folder));
      }),
  };
};
