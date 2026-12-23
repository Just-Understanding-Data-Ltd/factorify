/** This machine, as the steps of one attempt at a typed workflow use it. */
import { mkdirSync, utimesSync } from "node:fs";
import { type ClaimSpendLimits, runFolderPath } from "@factorify/application/control-plane/worker";
import { StepError, type StepHost, type HostTools } from "@factorify/sdk";
import { agentCapability, choiceOf } from "@factorify/sdk/settings";
import { Effect } from "effect";
import { DEFAULT_AGENT_WORKSPACE_ROOT } from "./agent-bridge";
import type { ClaimedRun, ControlPlaneClient } from "./client";
import type { Spend, WorkerRuntimeConfig } from "./runtime-config";
import type { QueueKeeper } from "./queue-keeper";
import { mediaTool } from "./media";
import { labelMedia } from "./media-labels";
import type { SpendLedger } from "./spend-ledger";
import { askAgent, publishFile, runCommand, type Work, type WorkSite } from "./step-work";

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
}): StepHost & {
  /** For when the attempt is over: it asks for no more room. */
  readonly end: () => void;
} => {
  const { run, client, runtime, queues, signal, spendLimits, ledger, onPlaced } = job;
  const { room: takeRoom, end } = queues.forRun();
  /** The worker queues this run's steps hold now, one entry for each hold. */
  const holding: Array<ReadonlyArray<string>> = [];
  /** Messages that a question of this attempt answers or carries on from. */
  const answering = new Set<string>();

  const toolsFor = ({ name, needs, feedback, report, notes }: Parameters<StepHost["tools"]>[0], folder: string): HostTools => {
    const site: WorkSite = { run, stageId: name, holdsGpu: queues.takesGpu(needs), folder, client, runtime, signal };
    let asked = 0;
    const onRateLimit = () => queues.rateLimited(holding.flat());
    const record = (spend: Spend): Effect.Effect<void> => {
      const { costMillicents, providerId } = spend;
      if (costMillicents === undefined && providerId === undefined) return Effect.void;
      ledger.add(name, spend);
      return report.addCost({ millicents: costMillicents ?? 0, providerId });
    };
    /** Costs count whether or not the work succeeded. */
    const settle = <A>(work: Work<A>): Effect.Effect<A, StepError> => {
      if (work.ok) return Effect.as(record(work.spend), work.value);
      const { errorSignature, errorMessage, retryable } = work.failure;
      if (errorSignature.startsWith("provider_rate_limit_")) onRateLimit();
      return Effect.andThen(
        record(work.failure),
        new StepError({ signature: errorSignature, message: errorMessage, ...(retryable ? { retryable } : {}) }),
      );
    };
    return {
      folder,
      addCost: ({ millicents, providerId }) => record({ costMillicents: millicents, providerId }),
      askAgent: ({ agent, instanceId, model, reasoning, options, prompt, thread, timeoutSec, tools }) =>
        Effect.suspend(() => {
          const capability = agentCapability(instanceId);
          if (!queues.has(capability)) {
            return new StepError({ signature: "agent_unavailable", message: `This worker cannot ask the agent "${instanceId}"`, needs: [capability] });
          }
          asked += 1;
          // ":" cannot be in a step's name, so no two questions of a run share a conversation.
          const sessionId = `${run.id}:${name}:${run.attempts}:${asked}`;
          return askAgent(site, {
            prompt,
            provider: instanceId,
            model,
            reasoning,
            options,
            thread,
            timeoutSec,
            tools,
            sessionId,
            spendLimits: spendLimits ? { ...spendLimits, runSpentMillicents: ledger.total() } : undefined,
            onCutShort: record,
            takeWaiting: (message) => {
              const key = `${message.session_id}#${message.turn_index}`;
              if (answering.has(key)) return false;
              answering.add(key);
              return true;
            },
          });
        }).pipe(
          Effect.tap((work) => (work.ok ? report.setSession(work.value.sessionId) : Effect.void)),
          Effect.flatMap(settle),
          Effect.map(({ text, sessionId, turn, choice }) => ({ text, thread: { ...choiceOf({ ...choice, agent }), sessionId, turn } })),
        ),
      runCommand: ({ command, stdin, timeoutSec }) =>
        Effect.flatMap(runCommand(site, { command, stdin, timeoutSec, onCutShort: record }), settle),
      generateMedia: mediaTool({ runtime, run, client, step: name, folder, feedback, notes, spendLimits, ledger, onRateLimit }),
      publishFile: (path) =>
        Effect.flatMap(publishFile(site, path), settle).pipe(Effect.tap((artifact) => labelMedia(site, path, artifact))),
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
        ledger.known(step.runSpentMillicents);
        const folder = runFolderPath(DEFAULT_AGENT_WORKSPACE_ROOT, { controlPlaneUrl: client.baseUrl, runId: run.id });
        if (folder === undefined) return new StepError({ signature: "invalid_run_id", message: "Rejected unsafe run id on worker" });
        return Effect.try({
          try: () => {
            mkdirSync(folder, { recursive: true });
            // Used from here on: the sweep removes what nothing has touched for a week.
            const now = new Date();
            utimesSync(folder, now, now);
          },
          catch: (err) => new StepError({ signature: "no_folder", message: `Could not make the run's folder: ${String(err)}`, retryable: true }),
        }).pipe(Effect.as(toolsFor(step, folder)));
      }),
  };
};
