/**
 * Doing one stage of a planned run: ask an agent, or run a command, and hand on what it produced.
 * What comes next is the control plane's decision (`client.advance`); nothing here knows the order.
 */
import { copyFileSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import {
  agentProviderById,
  buildSanitizedOAuthEnv,
  type ClaimSpendLimits,
  fillPrompt,
  isRetryableStatus,
  MAX_STAGE_OUTPUT_CHARS,
  needsScore,
  pendingOperatorTurn,
  putR2Buffer,
  readVerdict,
  sha256Hex,
  stageFolderPath,
  type StageInput,
  type StageResult,
  type WorkStage,
} from "@tx-agent-kit/application/control-plane/worker";
import { Effect, Option, Schema } from "effect";
import { DEFAULT_AGENT_WORKSPACE_ROOT, tryExecutePendingAgentTurn } from "./agent-bridge";
import type { ClaimedRun, ControlPlaneClient, FinishedStage } from "./client";
import { type ExecutionOutcome, r2ConfigOf, type WorkerRuntimeConfig } from "./executors";
import { runProcess } from "./subprocess";

const AGENT_STAGE_TIMEOUT_SEC = 900;
const COMMAND_STAGE_TIMEOUT_SEC = 3600;
/** sysexits EX_TEMPFAIL: the command failed for now, and the same stage is worth another try. */
const EXIT_TRY_AGAIN = 75;

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".json": "application/json",
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".pdf": "application/pdf",
};

export type StageOutcome =
  | { readonly ok: true; readonly finished: FinishedStage }
  | { readonly ok: false; readonly failure: ExecutionOutcome };

interface StageJob {
  readonly run: ClaimedRun;
  readonly stage: WorkStage;
  readonly input: StageInput;
  readonly folder: string;
  readonly client: ControlPlaneClient;
  readonly runtime: WorkerRuntimeConfig;
  readonly signal: AbortSignal;
  readonly spendLimits: ClaimSpendLimits | undefined;
}

interface Produced {
  readonly output: string;
  readonly costMillicents?: number | undefined;
  readonly providerId?: string | undefined;
}

type Failure = Omit<ExecutionOutcome, "ok" | "stageId" | "stageKind" | "durationMs"> & { readonly errorSignature: string };
const failed = (failure: Failure) => ({ ok: false as const, failure });
type Work = { readonly ok: true; readonly produced: Produced } | { readonly ok: false; readonly failure: Failure };

const text = (value: Schema.Json | undefined): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);

/** Ask an agent. The question joins the run's conversation, so an operator can read it and carry on from it. */
const askAgent = (job: StageJob, ask: { readonly prompt: string; readonly provider?: string | undefined; readonly model?: string | undefined }): Effect.Effect<Work> =>
  Effect.gen(function* () {
    const { run, stage, input, client } = job;
    const providerId = ask.provider ?? text(input.arm["provider"]) ?? "claude";
    const provider = agentProviderById(providerId);
    if (provider === undefined) {
      return failed({ errorSignature: "unknown_agent_provider", errorMessage: `Stage "${stage.id}" names the agent "${providerId}", which this worker does not have` });
    }
    const filled = fillPrompt(ask.prompt, input);
    if (!filled.ok) return failed({ errorSignature: "invalid_prompt", errorMessage: filled.message });

    // An operator who wrote to this stage while the run waited is answered instead of the factory's own question.
    const thread = yield* client.getRunHierarchy(run.id).pipe(Effect.map((hierarchy) => hierarchy.agentThread), Effect.option);
    const waiting = Option.isSome(thread) ? pendingOperatorTurn(thread.value) : undefined;
    if (waiting?.stage_id !== stage.id) {
      const sessionId = `${run.id}-${stage.id}-${run.attempts}`;
      const asked = yield* client
        .upsertSession({
          sessionId,
          runId: run.id,
          stageId: stage.id,
          protocol: provider.protocol,
          providerId,
          nativeSessionId: sessionId,
          workspacePath: job.folder,
          status: "active",
        })
        .pipe(
          Effect.andThen(client.postAgentMessage(run.id, { sessionId, stageId: stage.id, role: "user", contentText: filled.text })),
          Effect.result,
        );
      if (asked._tag === "Failure") {
        return failed({ retryable: isRetryableStatus(asked.failure.status), errorSignature: "agent_session_unavailable", errorMessage: `Could not start the agent's conversation: ${asked.failure.message}` });
      }
    }
    const turn = yield* tryExecutePendingAgentTurn(run, client, {
      signal: job.signal,
      ...(job.spendLimits ? { spendLimits: job.spendLimits } : {}),
      stage: {
        folder: job.folder,
        timeoutMs: (stage.timeoutSec ?? AGENT_STAGE_TIMEOUT_SEC) * 1000,
        model: ask.model ?? (ask.provider === undefined || ask.provider === text(input.arm["provider"]) ? text(input.arm["model"]) : undefined),
      },
    });
    if (turn === null) return failed({ retryable: true, errorSignature: "agent_turn_missing", errorMessage: "The stage's question was not found in the run's conversation" });
    if (!turn.ok || turn.answer === undefined) {
      const errorSignature = turn.errorSignature ?? "agent_error_result";
      return failed({
        errorSignature,
        errorMessage: turn.errorMessage ?? "The agent gave no answer",
        ...(errorSignature.startsWith("provider_rate_limit_") ? { retryable: true } : {}),
        ...(turn.providerId ? { providerId: turn.providerId } : {}),
      });
    }
    return { ok: true, produced: { output: turn.answer, costMillicents: turn.costMillicents, providerId: turn.providerId } };
  });

const CommandSpend = Schema.Struct({
  costMillicents: Schema.optional(Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)))),
  providerId: Schema.optional(Schema.String),
});
const decodeSpend = Schema.decodeUnknownOption(Schema.fromJsonString(CommandSpend));

/** What a command says it spent: `costMillicents` and `providerId` in the JSON object it prints. */
const reportedSpend = (output: string): { readonly costMillicents?: number; readonly providerId?: string } => {
  const { costMillicents, providerId } = Option.getOrElse(decodeSpend(output), (): typeof CommandSpend.Type => ({}));
  return { ...(costMillicents === undefined ? {} : { costMillicents }), ...(providerId === undefined ? {} : { providerId }) };
};

/** Run a command. It reads the stage's input as JSON on stdin, works in the run's folder, and prints its output. */
const runCommand = (job: StageJob, [bin, ...args]: readonly [string, ...ReadonlyArray<string>]): Effect.Effect<Work> =>
  Effect.gen(function* () {
    const { run, stage, input } = job;
    let output = "";
    const end = yield* runProcess({
      process: {
        bin,
        args,
        env: { ...buildSanitizedOAuthEnv(process.env), FACTORIFY_RUN_ID: run.id, FACTORIFY_STAGE_ID: stage.id, FACTORIFY_ATTEMPT: String(run.attempts) },
        stdinText: JSON.stringify(input),
      },
      cwd: job.folder,
      timeoutMs: (stage.timeoutSec ?? COMMAND_STAGE_TIMEOUT_SEC) * 1000,
      signal: job.signal,
      onStdout: (piece) => {
        if (output.length <= MAX_STAGE_OUTPUT_CHARS) output += piece;
      },
    });
    if (end === null) return failed({ errorSignature: "lease_lost", errorMessage: "The stage was stopped before its command started" });
    const spend = reportedSpend(output);
    if (end.exitCode === 0 && !end.timedOut) {
      return output.length > MAX_STAGE_OUTPUT_CHARS
        ? failed({ ...spend, errorSignature: "output_too_long", errorMessage: `The command printed over ${MAX_STAGE_OUTPUT_CHARS} characters; keep large output in the stage's artifact` })
        : { ok: true, produced: { output: output.trim(), ...spend } };
    }
    const why = end.stderr.trim() || output.trim().slice(-1000);
    return failed({
      ...spend,
      ...(end.exitCode === EXIT_TRY_AGAIN ? { retryable: true } : {}),
      errorSignature: end.exitCode === null ? "command_not_started" : end.timedOut ? "command_timeout" : `command_exit_${end.exitCode}`,
      errorMessage: end.timedOut ? `${bin} was stopped after ${stage.timeoutSec ?? COMMAND_STAGE_TIMEOUT_SEC} s. ${why}` : `${bin}: ${why}`,
    });
  });

/** Publish the file a command wrote: to R2, or into the artifacts folder this worker shares with the control plane. */
const publishFile = (
  { run, stage, folder, runtime }: StageJob,
  file: string,
): Effect.Effect<{ readonly ok: true; readonly artifact: NonNullable<StageResult["artifact"]> } | { readonly ok: false; readonly failure: Failure }> =>
  Effect.gen(function* () {
    const path = resolve(folder, file);
    const found = yield* Effect.try({ try: () => ({ real: realpathSync(path), root: realpathSync(folder) }), catch: () => undefined }).pipe(Effect.option);
    if (Option.isNone(found) || !found.value.real.startsWith(`${found.value.root}${sep}`) || !statSync(found.value.real).isFile()) {
      return failed({ errorSignature: "artifact_missing", errorMessage: `Stage "${stage.id}" did not leave the file "${file}" in its folder` });
    }
    const { real } = found.value;
    const body = readFileSync(real);
    const mimeType = MIME_BY_EXTENSION[extname(real).toLowerCase()] ?? "application/octet-stream";
    const facts = { sha256: sha256Hex(body), mimeType, bytes: body.byteLength };
    const name = `${stage.id}-${basename(file)}`.replaceAll(/[^\w.-]+/g, "-");
    const r2 = r2ConfigOf(runtime);
    if (r2 !== null) {
      const sent = yield* putR2Buffer({ cfg: r2, key: `runs/${run.id}/attempt-${run.attempts}/${name}`, body, contentType: mimeType }).pipe(Effect.result);
      return sent._tag === "Success"
        ? { ok: true, artifact: { uri: sent.success.uri, ...facts } }
        : failed({ retryable: true, errorSignature: "r2_backup_failed", errorMessage: `Could not upload "${file}": ${sent.failure.message}` });
    }
    if (runtime.artifactsRoot === undefined) {
      return failed({
        errorSignature: "nowhere_to_publish",
        errorMessage: `Stage "${stage.id}" made "${file}", but this worker has neither R2 nor FACTORIFY_ARTIFACTS_ROOT to publish it to`,
      });
    }
    const target = join(runtime.artifactsRoot, run.id, `attempt-${run.attempts}`, name);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(real, target);
    return { ok: true, artifact: { uri: `file://${target}`, ...facts } };
  });

/** Do one stage's work and publish its file, if it makes one. Every failure is reported against the stage. */
export const runStage = (job: Omit<StageJob, "folder">): Effect.Effect<StageOutcome> =>
  Effect.gen(function* () {
    const { run, stage } = job;
    const startedAt = Date.now();
    const fail = (failure: Failure): StageOutcome => ({
      ok: false,
      failure: { ok: false, stageId: stage.id, stageKind: stage.kind, durationMs: Date.now() - startedAt, ...failure },
    });
    const folder = stageFolderPath(DEFAULT_AGENT_WORKSPACE_ROOT, run.id);
    if (folder === undefined) return fail({ errorSignature: "invalid_run_id", errorMessage: "Rejected unsafe runId on worker" });
    mkdirSync(folder, { recursive: true });
    const placed: StageJob = { ...job, folder };

    const work = yield* "agent" in stage.run ? askAgent(placed, stage.run.agent) : runCommand(placed, stage.run.command);
    if (!work.ok) return fail(work.failure);
    const { output, costMillicents, providerId } = work.produced;
    const spend = {
      ...(costMillicents === undefined ? {} : { costMillicents }),
      ...(providerId === undefined ? {} : { providerId }),
    };
    const verdict = stage.kind === "eval" ? readVerdict(output) : undefined;
    if (needsScore(stage) && verdict === undefined) {
      return fail({ ...spend, retryable: true, errorSignature: "no_verdict", errorMessage: `Stage "${stage.id}" must answer with JSON holding a score from 0 to 100` });
    }
    const file = "command" in stage.run ? stage.run.artifact : undefined;
    const published = file === undefined ? undefined : yield* publishFile(placed, file);
    if (published?.ok === false) return fail({ ...spend, ...published.failure });
    return {
      ok: true,
      finished: {
        stageId: stage.id,
        output,
        ...(published ? { artifact: published.artifact } : {}),
        ...(verdict ? { score: verdict.score, ...(verdict.blockers === undefined ? {} : { blockers: verdict.blockers }) } : {}),
        durationMs: Date.now() - startedAt,
        ...spend,
      },
    };
  });
