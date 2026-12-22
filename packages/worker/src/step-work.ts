/**
 * The work a worker can do for a run, whatever asked for it: a stage of a JSON plan (stages.ts) or a
 * step of a typed workflow (step-host.ts). Failures are values; each caller reports them its own way.
 */
import { createHash } from "node:crypto";
import { copyFileSync, createReadStream, mkdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import {
  type ClaimSpendLimits,
  isRetryableStatus,
  MAX_STAGE_OUTPUT_CHARS,
  pendingOperatorTurn,
  putR2File,
} from "@tx-agent-kit/application/control-plane/worker";
import { buildSanitizedOAuthEnv, runProcess } from "@tx-agent-kit/provider-core/node";
import { providerById, providerForProtocol } from "@tx-agent-kit/provider-registry";
import type { WantedSettings } from "@tx-agent-kit/provider-core";
import type { AgentChoice, AgentThread as CarriedThread, Artifact } from "@tx-agent-kit/sdk/protocol";
import { choiceOf } from "@tx-agent-kit/sdk/settings";
import { Effect, Option, Schema } from "effect";
import { runAgentTurn } from "./agent-bridge";
import { answerOf, isAtHand } from "./agent-threads";
import { type AgentThread, type ClaimedRun, type ControlPlaneClient, patiently, type WorkerClientError } from "./client";
import { r2ConfigOf, type WorkerRuntimeConfig } from "./executors";

const AGENT_TIMEOUT_SEC = 900;
const COMMAND_TIMEOUT_SEC = 3600;
/** sysexits EX_TEMPFAIL: the command failed for now, and the same work is worth another try. */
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

/** Whose work it is, and where it is done. */
export interface WorkSite {
  readonly run: ClaimedRun;
  /** The stage or step the work belongs to. */
  readonly stageId: string;
  /** The run's arm, whose `provider` and `model` are the defaults for its agents. */
  readonly arm: Schema.JsonObject;
  readonly folder: string;
  readonly client: ControlPlaneClient;
  readonly runtime: WorkerRuntimeConfig;
  /** Fires when the attempt ends early. */
  readonly signal: AbortSignal;
}

export interface Spend {
  readonly costMillicents?: number | undefined;
  readonly providerId?: string | undefined;
}

export interface WorkFailure extends Spend {
  readonly errorSignature: string;
  readonly errorMessage: string;
  readonly retryable?: boolean | undefined;
}

export type Work<A> = { readonly ok: true; readonly value: A; readonly spend: Spend } | { readonly ok: false; readonly failure: WorkFailure };

const failed = (failure: WorkFailure) => ({ ok: false as const, failure });

const nonBlank = (value: Schema.Json | undefined): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);

/** Marks a question the factory asked itself, so that it is never taken for an operator's message. */
const FACTORY_QUESTION = JSON.stringify({ askedBy: "factory" });

/** The operator's message a stage has not answered yet: the last message of its conversations, when a person wrote it. */
export const waitingOperatorMessage = (thread: AgentThread, stageId: string): AgentThread[number] | undefined => {
  const waiting = pendingOperatorTurn(thread.filter((message) => message.stage_id === stageId));
  return waiting?.metadata_json === FACTORY_QUESTION ? undefined : waiting;
};

/** `reasoning` and `options` are checked against the model that answers. */
export interface AgentQuestion extends WantedSettings {
  readonly prompt: string;
  /** A configured provider: a built-in one, or one with its own sign-in, home or address. */
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
  readonly timeoutSec?: number | undefined;
  /** The conversation the question starts. No two questions may share one: a session has one answer at a time. */
  readonly sessionId: string;
  /** A conversation to carry on. What was said in it after the thread's last answer is left out. */
  readonly thread?: CarriedThread | undefined;
  readonly spendLimits: ClaimSpendLimits | undefined;
  /** Claims a message for this question, to answer it or to carry on right after it; false when another question has it. */
  readonly takeWaiting: (message: AgentThread[number]) => boolean;
}

export interface AgentAnswer {
  readonly text: string;
  readonly sessionId: string;
  /** The answer's place in the session. */
  readonly turn: number;
  /** Who answered, with the settings that were really used. */
  readonly choice: AgentChoice;
}

/**
 * Ask an agent. The question joins the run's conversation, so an operator can read it and carry on
 * from it. An operator who wrote to this stage while the run waited is answered instead of the
 * factory's own question.
 */
export const askAgent = (site: WorkSite, question: AgentQuestion): Effect.Effect<Work<AgentAnswer>> =>
  Effect.suspend(() => {
    // Stops the agent when only this question is interrupted, and not the whole attempt.
    const own = new AbortController();
    const signal = AbortSignal.any([site.signal, own.signal]);
    return Effect.gen(function* () {
      const { run, stageId, arm, client, folder } = site;
      const armProvider = nonBlank(arm["provider"]);
      const providerId = question.provider ?? armProvider ?? "claude";
      const unavailable = (doing: string) => (err: WorkerClientError) =>
        failed({ retryable: isRetryableStatus(err.status), errorSignature: "agent_session_unavailable", errorMessage: `Could not ${doing}: ${err.message}` });
      const builtIn = providerById(providerId);
      const instance = builtIn ? undefined : yield* patiently(client.resolveProviderCredential(providerId)).pipe(Effect.result);
      if (instance?._tag === "Failure") return unavailable(`look up the agent "${providerId}"`)(instance.failure);
      const provider = builtIn ?? providerForProtocol(instance?.success.protocol ?? "");
      if (provider === undefined) {
        return failed({ errorSignature: "unknown_agent_provider", errorMessage: `"${stageId}" names the agent "${providerId}", which this worker does not have` });
      }

      const before = yield* patiently(client.getRunHierarchy(run.id)).pipe(Effect.result);
      if (before._tag === "Failure") return unavailable("read the run's conversation")(before.failure);
      const waiting = waitingOperatorMessage(before.success.agentThread, stageId);
      const operators = waiting !== undefined && question.takeWaiting(waiting) ? waiting : undefined;
      let hierarchy = before.success;
      const { thread } = operators === undefined ? question : {};
      const last = thread && answerOf(hierarchy, thread);
      if (thread !== undefined && last === undefined) {
        return failed({ errorSignature: "agent_thread_missing", errorMessage: `The conversation "${thread.sessionId}" up to turn ${thread.turn} is not one of this run's` });
      }
      const atHand = last !== undefined && isAtHand(hierarchy, last, folder);
      // An agent that can copy a conversation always gets a copy, so the thread stays as it was for others to carry on.
      const goesOn = atHand && provider.capabilities.resume && !provider.capabilities.fork && question.takeWaiting(last);
      const isCopy = thread !== undefined && !goesOn;
      const sessionId = operators?.session_id ?? (goesOn ? last.session_id : question.sessionId);
      if (operators === undefined) {
        const asked = yield* patiently(
          client.upsertSession({
            sessionId,
            runId: run.id,
            stageId,
            protocol: provider.info.protocol,
            providerId,
            nativeSessionId: (goesOn ? hierarchy.sessions.find(({ session_id }) => session_id === sessionId)?.native_session_id : undefined) ?? sessionId,
            workspacePath: folder,
            ...(isCopy ? { parentSessionId: thread.sessionId, forkedFromTurn: thread.turn } : {}),
            status: "active",
          }),
        ).pipe(
          Effect.andThen(
            client.postAgentMessage(run.id, {
              sessionId,
              stageId,
              role: "user",
              ...(isCopy ? { mode: "fork" } : goesOn ? { mode: "resume" } : {}),
              contentText: question.prompt,
              metadataJson: FACTORY_QUESTION,
            }),
          ),
          Effect.andThen(patiently(client.getRunHierarchy(run.id))),
          Effect.result,
        );
        if (asked._tag === "Failure") return unavailable("start the agent's conversation")(asked.failure);
        hierarchy = asked.success;
      }
      // Looked up by conversation: other steps of the run may be asking their own questions now.
      const message = operators ?? pendingOperatorTurn(hierarchy.agentThread.filter(({ session_id }) => session_id === sessionId));
      if (message === undefined) {
        return failed({ retryable: true, errorSignature: "agent_turn_missing", errorMessage: "The question was not found in the run's conversation" });
      }
      const session = hierarchy.sessions.find(({ session_id }) => session_id === sessionId);
      // A model belongs to its provider, and an operator may be talking to another one.
      const answers = session?.provider_id && session.provider_id !== "agent-bridge" ? session.provider_id : undefined;
      const sameAgent =
        answers !== undefined
          ? answers === providerId
          : session === undefined ? provider.info.id === "claude" : providerForProtocol(session.protocol) === provider;
      const model = question.model ?? (providerId === (armProvider ?? "claude") ? nonBlank(arm["model"]) : undefined);
      const settings: WantedSettings = sameAgent ? { reasoning: question.reasoning, options: question.options } : {};
      const turn = yield* runAgentTurn({
        run,
        client,
        hierarchy,
        message,
        session,
        workspacePath: folder,
        signal,
        spendLimits: question.spendLimits,
        stage: {
          timeoutMs: (question.timeoutSec ?? AGENT_TIMEOUT_SEC) * 1000,
          model: sameAgent ? model : undefined,
          ...settings,
          replay: isCopy && !(atHand && provider.capabilities.fork),
        },
      });
      const spend: Spend = { costMillicents: turn.costMillicents, providerId: turn.providerId };
      const choice = choiceOf({ instanceId: turn.providerId ?? providerId, model: turn.model, ...settings });
      if (turn.ok && turn.answer !== undefined) return { ok: true as const, value: { text: turn.answer, sessionId, turn: message.turn_index + 1, choice }, spend };
      const errorSignature = turn.errorSignature ?? "agent_error_result";
      return failed({
        ...spend,
        errorSignature,
        errorMessage: turn.errorMessage ?? "The agent gave no answer",
        ...(errorSignature.startsWith("provider_rate_limit_") ? { retryable: true } : {}),
      });
    }).pipe(Effect.onInterrupt(() => Effect.sync(() => own.abort())));
  });

const CommandSpend = Schema.Struct({
  costMillicents: Schema.optional(Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)))),
  providerId: Schema.optional(Schema.String),
});
const decodeSpend = Schema.decodeUnknownOption(Schema.fromJsonString(CommandSpend));

/** What a command says it spent: `costMillicents` and `providerId` in the JSON object it prints. */
const reportedSpend = (output: string): Spend => {
  const { costMillicents, providerId } = Option.getOrElse(decodeSpend(output), (): typeof CommandSpend.Type => ({}));
  return { ...(costMillicents === undefined ? {} : { costMillicents }), ...(providerId === undefined ? {} : { providerId }) };
};

/** Run a command in the run's folder and answer what it printed. */
export const runCommand = (
  site: WorkSite,
  { command: [bin, ...args], stdin, timeoutSec = COMMAND_TIMEOUT_SEC, onCutShort }: {
    readonly command: readonly [string, ...ReadonlyArray<string>];
    readonly stdin?: string | undefined;
    readonly timeoutSec?: number | undefined;
    /** Told what the command had said it spent when it was stopped before its end. */
    readonly onCutShort?: ((spend: Spend) => Effect.Effect<void>) | undefined;
  },
): Effect.Effect<Work<string>> =>
  Effect.gen(function* () {
    const { run, stageId } = site;
    let output = "";
    const end = yield* runProcess({
      process: {
        bin,
        args,
        env: { ...buildSanitizedOAuthEnv(process.env), FACTORIFY_RUN_ID: run.id, FACTORIFY_STAGE_ID: stageId, FACTORIFY_ATTEMPT: String(run.attempts) },
        ...(stdin === undefined ? {} : { stdinText: stdin }),
      },
      cwd: site.folder,
      timeoutMs: timeoutSec * 1000,
      signal: site.signal,
      onStdout: (piece) => {
        if (output.length <= MAX_STAGE_OUTPUT_CHARS) output += piece;
      },
    }).pipe(Effect.onInterrupt(() => Effect.suspend(() => onCutShort?.(reportedSpend(output)) ?? Effect.void)));
    if (end === null) return failed({ errorSignature: "lease_lost", errorMessage: "The attempt was stopped before the command started" });
    const spend = reportedSpend(output);
    if (end.exitCode === 0 && !end.timedOut) {
      return output.length > MAX_STAGE_OUTPUT_CHARS
        ? failed({ ...spend, errorSignature: "output_too_long", errorMessage: `The command printed over ${MAX_STAGE_OUTPUT_CHARS} characters; keep large output in a file` })
        : { ok: true as const, value: output.trim(), spend };
    }
    const why = end.stderr.trim() || output.trim().slice(-1000);
    return failed({
      ...spend,
      ...(end.exitCode === EXIT_TRY_AGAIN ? { retryable: true } : {}),
      errorSignature: end.exitCode === null ? "command_not_started" : end.timedOut ? "command_timeout" : `command_exit_${end.exitCode}`,
      errorMessage: end.timedOut ? `${bin} was stopped after ${timeoutSec} s. ${why}` : `${bin}: ${why}`,
    });
  });

const sha256OfFile = (path: string): Effect.Effect<string, string> =>
  Effect.tryPromise({
    try: (signal) => {
      const hash = createHash("sha256");
      return pipeline(createReadStream(path), hash, { signal }).then(() => hash.digest("hex"));
    },
    catch: (err) => String(err),
  });

const MAX_NAME_CHARS = 150;

/** A file's published name: whose it is, its own name, and a mark of its content when several could share both. */
const publishedName = (stageId: string, file: string, mark: string | undefined): string => {
  const extension = extname(file).replaceAll(/[^\w.]+/g, "").slice(0, 16);
  const stem = `${stageId}-${basename(file, extname(file))}`.replaceAll(/[^\w.-]+/g, "-").replaceAll(/\.{2,}/g, ".").slice(0, MAX_NAME_CHARS);
  return `${stem}${mark === undefined ? "" : `-${mark}`}${extension}`;
};

/**
 * Publish a file from the run's folder: to R2, into the artifacts folder this worker shares with the
 * control plane, or else through the control plane itself.
 */
export const publishFile = (
  site: WorkSite,
  file: string,
  options: { readonly markContent: boolean },
): Effect.Effect<Work<Artifact>> =>
  Effect.gen(function* () {
    const { run, stageId, folder, runtime, client } = site;
    const found = yield* Effect.try({
      try: () => {
        const real = realpathSync(resolve(folder, file));
        const inside = real.startsWith(`${realpathSync(folder)}${sep}`);
        const stat = statSync(real);
        return inside && stat.isFile() ? { real, bytes: stat.size } : undefined;
      },
      catch: () => undefined,
    }).pipe(Effect.orElseSucceed(() => undefined));
    if (found === undefined) {
      return failed({ errorSignature: "artifact_missing", errorMessage: `"${stageId}" did not leave the file "${file}" in its folder` });
    }
    const { real, bytes } = found;
    const hashed = yield* sha256OfFile(real).pipe(Effect.result);
    if (hashed._tag === "Failure") return failed({ errorSignature: "artifact_unreadable", errorMessage: `Could not read "${file}": ${hashed.failure}` });
    const sha256 = hashed.success;
    const mimeType = MIME_BY_EXTENSION[extname(real).toLowerCase()] ?? "application/octet-stream";
    const facts = { sha256, mimeType, bytes };
    const r2 = r2ConfigOf(runtime);
    // The control plane refuses to change a file it has, so what is sent to it is always marked.
    const marked = options.markContent || (r2 === null && runtime.artifactsRoot === undefined);
    const name = publishedName(stageId, file, marked ? sha256.slice(0, 12) : undefined);
    const published = (artifact: Artifact) => ({ ok: true as const, value: artifact, spend: {} });

    if (r2 !== null) {
      const sent = yield* putR2File({ cfg: r2, key: `runs/${run.id}/attempt-${run.attempts}/${name}`, path: real, sha256, bytes, contentType: mimeType }).pipe(Effect.result);
      return sent._tag === "Success"
        ? published({ uri: sent.success.uri, ...facts })
        : failed({ retryable: true, errorSignature: "r2_backup_failed", errorMessage: `Could not upload "${file}": ${sent.failure.message}` });
    }
    if (runtime.artifactsRoot !== undefined) {
      const target = join(resolve(runtime.artifactsRoot), run.id, `attempt-${run.attempts}`, name);
      const copied = yield* Effect.try({
        try: () => {
          mkdirSync(dirname(target), { recursive: true });
          copyFileSync(real, target);
        },
        catch: (err) => String(err),
      }).pipe(Effect.result);
      return copied._tag === "Success"
        ? published({ uri: `file://${target}`, ...facts })
        : failed({ retryable: true, errorSignature: "artifact_not_copied", errorMessage: `Could not copy "${file}" to the artifacts folder: ${copied.failure}` });
    }
    const uploaded = yield* patiently(client.uploadFile({ runId: run.id, attempt: run.attempts, name, path: real, ...facts })).pipe(Effect.result);
    return uploaded._tag === "Success"
      ? published(uploaded.success)
      : failed({
          retryable: !uploaded.failure.undecodable && isRetryableStatus(uploaded.failure.status),
          errorSignature: "artifact_upload_failed",
          errorMessage: `Could not send "${file}" to the control plane: ${uploaded.failure.message}`,
        });
  });
