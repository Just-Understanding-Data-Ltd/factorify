/**
 * Doing one stage of a planned run: ask an agent, or run a command, and hand on what it produced.
 * What comes next is the control plane's decision (`client.advance`); nothing here knows the order.
 */
import { mkdirSync } from "node:fs";
import {
  type ClaimSpendLimits,
  fillPrompt,
  readVerdict,
  stageFolderPath,
  type StageInput,
  type WorkStage,
} from "@tx-agent-kit/application/control-plane/worker";
import { Effect } from "effect";
import { DEFAULT_AGENT_WORKSPACE_ROOT } from "./agent-bridge";
import type { ClaimedRun, ControlPlaneClient, FinishedStage } from "./client";
import type { ExecutionOutcome, WorkerRuntimeConfig } from "./executors";
import { askAgent, publishFile, runCommand, type Work, type WorkFailure, type WorkSite } from "./step-work";

export type StageOutcome =
  | { readonly ok: true; readonly finished: FinishedStage }
  | { readonly ok: false; readonly failure: ExecutionOutcome };

interface StageJob {
  readonly run: ClaimedRun;
  readonly stage: WorkStage;
  readonly input: StageInput;
  readonly client: ControlPlaneClient;
  readonly runtime: WorkerRuntimeConfig;
  readonly signal: AbortSignal;
  readonly spendLimits: ClaimSpendLimits | undefined;
}

/** What the stage's agent or command produced. A command reads the stage's input as JSON on stdin. */
const produce = ({ run, stage, input, spendLimits }: StageJob, site: WorkSite): Effect.Effect<Work<string>> => {
  const { timeoutSec } = stage;
  if ("command" in stage.run) return runCommand(site, { command: stage.run.command, stdin: JSON.stringify(input), timeoutSec });
  const { prompt, provider, model } = stage.run.agent;
  const filled = fillPrompt(prompt, input);
  if (!filled.ok) return Effect.succeed({ ok: false, failure: { errorSignature: "invalid_prompt", errorMessage: filled.message } });
  return askAgent(site, {
    prompt: filled.text,
    provider,
    model,
    timeoutSec,
    sessionId: `${run.id}-${stage.id}-${run.attempts}`,
    spendLimits,
    takeWaiting: () => true,
  }).pipe(Effect.map((work) => (work.ok ? { ...work, value: work.value.text } : work)));
};

/** Do one stage's work and publish its file, if it makes one. Every failure is reported against the stage. */
export const runStage = (job: StageJob): Effect.Effect<StageOutcome> =>
  Effect.gen(function* () {
    const { run, stage } = job;
    const startedAt = Date.now();
    const fail = ({ costMillicents, providerId, retryable, ...failure }: WorkFailure): StageOutcome => ({
      ok: false,
      failure: {
        ok: false,
        stageId: stage.id,
        stageKind: stage.kind,
        durationMs: Date.now() - startedAt,
        ...failure,
        ...(retryable ? { retryable } : {}),
        ...(costMillicents === undefined ? {} : { costMillicents }),
        ...(providerId === undefined ? {} : { providerId }),
      },
    });
    const folder = stageFolderPath(DEFAULT_AGENT_WORKSPACE_ROOT, run.id);
    if (folder === undefined) return fail({ errorSignature: "invalid_run_id", errorMessage: "Rejected unsafe runId on worker" });
    mkdirSync(folder, { recursive: true });
    const site: WorkSite = { run, stageId: stage.id, arm: job.input.arm, folder, client: job.client, runtime: job.runtime, signal: job.signal };

    const work = yield* produce(job, site);
    if (!work.ok) return fail(work.failure);
    const { value: output, spend } = work;
    const verdict = stage.kind === "eval" ? readVerdict(output) : undefined;
    if (stage.kind === "eval" && verdict === undefined) {
      return fail({ ...spend, retryable: true, errorSignature: "no_verdict", errorMessage: `Stage "${stage.id}" must answer with JSON holding a score from 0 to 100` });
    }
    const file = "command" in stage.run ? stage.run.artifact : undefined;
    const published = file === undefined ? undefined : yield* publishFile(site, file, { markContent: false });
    if (published?.ok === false) return fail({ ...published.failure, ...spend });
    return {
      ok: true,
      finished: {
        stageId: stage.id,
        output,
        ...(published ? { artifact: published.value } : {}),
        ...(verdict ? { score: verdict.score, ...(verdict.blockers === undefined ? {} : { blockers: verdict.blockers }) } : {}),
        durationMs: Date.now() - startedAt,
        ...(spend.costMillicents === undefined ? {} : { costMillicents: spend.costMillicents }),
        ...(spend.providerId === undefined ? {} : { providerId: spend.providerId }),
      },
    };
  });
