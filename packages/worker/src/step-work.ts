/** The work a worker can do for a step of a run. Failures are values, which step-host.ts reports. */
import { accessSync, constants, copyFileSync, realpathSync, statSync } from "node:fs";
import { basename, extname, join, resolve, sep } from "node:path";
import {
  attemptFolder,
  keepFile,
  type PaidCallLimits,
  pendingOperatorTurn,
  publishedR2Key,
  putR2File,
  sha256OfFile,
} from "@factorify/application/control-plane/worker";
import { buildSanitizedOAuthEnv, exitCodeOf, HangLimit, hungFor, runProcess } from "@factorify/provider-core/node";
import { providerById, providerForProtocol } from "@factorify/provider-registry";
import type { TurnTool, WantedSettings } from "@factorify/provider-core";
import type { CommandRun, StandingConversation } from "@factorify/sdk";
import { type AgentChoice, type AgentThread, type Artifact, MAX_ENTRY_VALUE_CHARS, mimeTypeOf, runOfStanding, standingSessionId, type StepUsage } from "@factorify/sdk/protocol";
import { choiceOf } from "@factorify/sdk/settings";
import { Effect, identity, Option, Schema } from "effect";
import { runAgentTurn } from "./agent-bridge";
import type { RegisteredProvider } from "./agent-turn-stream";
import { answerOf, FACTORY_QUESTION, isAtHand, joined, nativeIdOf, providerIdOf, waitingFor, withoutFailedTurns } from "./agent-threads";
import { type AgentMessage, type ClaimedRun, type ControlPlaneClient, type Conversations, isTransient, outcomeRetries, patiently, WorkerClientError } from "./client";
import { programEnvironment } from "./machine-share";
import type { Spend, WorkerRuntimeConfig } from "./runtime-config";

const AGENT_TIMEOUT_SEC = 900;
/** How much an agent is told of a conversation that has gone on for weeks, when it no longer has it itself. */
const MAX_STANDING_CHARS = 100_000;
const COMMAND_TIMEOUT_SEC = 3600;
/** sysexits EX_TEMPFAIL: the command failed for now, and the same work is worth another try. */
const EXIT_TRY_AGAIN = 75;
/** What ends a program from outside: a person, a service manager, or the system when memory runs out. */
const FROM_OUTSIDE = ["SIGHUP", "SIGINT", "SIGKILL", "SIGTERM"] as const;

/** Whose work it is, and where it is done. */
export interface WorkSite {
  readonly run: ClaimedRun;
  /** The step the work belongs to. */
  readonly stageId: string;
  /** Whether that step has the GPU, or a part of it. */
  readonly holdsGpu: boolean;
  readonly folder: string;
  readonly client: ControlPlaneClient;
  readonly runtime: WorkerRuntimeConfig;
  /** Fires when the attempt ends early. */
  readonly signal: AbortSignal;
  /** The first wait before the control plane is asked again to take an outcome. */
  readonly retryBaseMs: number;
}

export interface WorkFailure extends Spend {
  readonly errorSignature: string;
  readonly errorMessage: string;
  readonly retryable?: boolean | undefined;
}

export type Work<A> = { readonly ok: true; readonly value: A; readonly spend: Spend } | { readonly ok: false; readonly failure: WorkFailure };

const failed = (failure: WorkFailure) => ({ ok: false as const, failure });

/** `reasoning` and `options` are checked against the model that answers. */
interface AgentQuestion extends WantedSettings {
  readonly prompt: string;
  /** What the prompt says of an earlier try that was cut off. */
  readonly cutOff?: string | undefined;
  /** A configured provider: a built-in one, or one with its own sign-in, home or address. */
  readonly provider: string;
  readonly model?: string | undefined;
  readonly timeoutSec?: number | undefined;
  /** The conversation the question starts. No two questions may share one: a session has one answer at a time. */
  readonly sessionId: string;
  /** A conversation to carry on. What was said in it after the thread's last answer is left out. */
  readonly thread?: AgentThread | undefined;
  /** The question goes on with a conversation that outlasts the run, wherever that is by now. Nobody else writes in it. */
  readonly standing?: StandingConversation | undefined;
  readonly tools?: ReadonlyArray<TurnTool> | undefined;
  readonly answerSchema?: Schema.JsonObject | undefined;
  readonly spendLimits: PaidCallLimits | undefined;
  /** The messages that the attempt's questions answer or carry on from, so that no two take the same one. */
  readonly answering: Set<string>;
  /** Told what the question has cost so far, each time its agent names a price. */
  readonly onSpend?: ((spend: Spend) => void) | undefined;
  /** Told the provider when its key paid for an answer that came without a price. */
  readonly onNoPrice?: ((providerId: string) => void) | undefined;
  /** Told once what the answer used, however it ended and whoever pays. */
  readonly onUsed?: ((usage: StepUsage) => void) | undefined;
}

interface AgentAnswer {
  readonly text: string;
  readonly sessionId: string;
  /** The answer's place in the session. */
  readonly turn: number;
  /** Who answered, with the settings that were really used. */
  readonly choice: AgentChoice;
}

/** What was said in a standing conversation in the runs before this one, back to where no more of it fits. */
const ofEarlierRuns = (client: ControlPlaneClient, goesOnFrom: string | undefined, room = MAX_STANDING_CHARS): Effect.Effect<Conversations, WorkerClientError> =>
  Effect.gen(function* () {
    const nothing: Conversations = { sessions: [], messages: [] };
    if (goesOnFrom === undefined || room <= 0) return nothing;
    // Old runs are removed.
    const found = yield* Effect.catchIf(patiently(client.getConversations(goesOnFrom)), ({ status }) => status === 404, () => Effect.succeed(nothing));
    const session = found.sessions.find(({ session_id }) => session_id === standingSessionId(goesOnFrom));
    const before = session?.parent_session_id ? runOfStanding(session.parent_session_id) : undefined;
    const left = found.messages.reduce((sum, { content_text }) => sum - content_text.length, room);
    return joined(yield* ofEarlierRuns(client, before, left), found, MAX_STANDING_CHARS);
  });

const unavailable = (doing: string) => (err: WorkerClientError) =>
  failed({ retryable: isTransient(err), errorSignature: "agent_session_unavailable", errorMessage: `Could not ${doing}: ${err.message}` });

const messageKeyOf = ({ session_id, turn_index }: AgentMessage): string => `${session_id}#${turn_index}`;

const resolveAgentProvider = (
  client: ControlPlaneClient,
  providerId: string,
  stageId: string,
): Effect.Effect<RegisteredProvider | Work<AgentAnswer>> =>
  Effect.gen(function* () {
    const builtIn = providerById(providerId);
    if (builtIn !== undefined) return builtIn;
    const instance = yield* patiently(client.resolveProviderCredential(providerId)).pipe(Effect.result);
    if (instance._tag === "Failure") return unavailable(`look up the agent "${providerId}"`)(instance.failure);
    const provider = providerForProtocol(instance.success.protocol ?? "");
    if (provider !== undefined) return provider;
    return failed({ errorSignature: "unknown_agent_provider", errorMessage: `"${stageId}" names the agent "${providerId}", which this worker does not have` });
  });

type ConversationPlan =
  | {
      readonly _tag: "operator";
      readonly sessionId: string;
      readonly operatorMessage: AgentMessage;
      readonly earlier: ReadonlyArray<AgentMessage>;
    }
  | {
      readonly _tag: "factory";
      readonly sessionId: string;
      readonly nativeId: string | undefined;
      readonly goesOn: boolean;
      readonly isCopy: boolean;
      readonly atHand: boolean;
      readonly parentOfStanding: string | undefined;
    };

/** Decide whether this question answers a waiting operator message or starts/continues a factory conversation. */
const planConversation = (input: {
  readonly conversations: Conversations;
  readonly earlierRuns: Conversations;
  readonly question: AgentQuestion;
  readonly stageId: string;
  readonly provider: RegisteredProvider;
  readonly folder: string;
}): ConversationPlan | Work<AgentAnswer> => {
  const { conversations, earlierRuns, question, stageId, provider, folder } = input;
  const { provider: providerId, standing } = question;
  const take = (message: AgentMessage): boolean => {
    const key = messageKeyOf(message);
    const isFree = !question.answering.has(key);
    question.answering.add(key);
    return isFree;
  };
  const waiting = standing ? [] : waitingFor(conversations, stageId);
  const latest = waiting.at(-1);
  if (latest !== undefined && take(latest)) {
    return {
      _tag: "operator",
      sessionId: latest.session_id,
      operatorMessage: latest,
      earlier: waiting.slice(0, -1).filter(take),
    };
  }

  const { thread } = question;
  const last = thread && answerOf(conversations, thread);
  if (thread !== undefined && last === undefined) {
    return failed({ errorSignature: "agent_thread_missing", errorMessage: `The conversation "${thread.sessionId}" up to turn ${thread.turn} is not one of this run's` });
  }
  const holder = providerIdOf(conversations.sessions.find(({ session_id }) => session_id === last?.session_id));
  // Another provider does not have the conversation, not even another login of the same agent, and is told what was said.
  const atHand = last !== undefined && (holder ?? providerId) === providerId && isAtHand(conversations, last, folder);
  // An agent that can copy a conversation always gets a copy, so the thread stays as it was for others to carry on.
  const goesOn = atHand && provider.capabilities.resume && !provider.capabilities.fork && take(last);
  const isCopy = thread !== undefined && !goesOn;
  const sessionId = goesOn ? last.session_id : question.sessionId;
  const goesOnFrom = standing?.goesOnFrom;
  const parentOfStanding =
    goesOnFrom === undefined
      ? undefined
      : earlierRuns.sessions.find(({ session_id }) => session_id === standingSessionId(goesOnFrom))?.session_id;
  const nativeId =
    goesOn || standing
      ? (nativeIdOf(conversations, sessionId, providerId) ?? (parentOfStanding && nativeIdOf(conversations, parentOfStanding, providerId)))
      : undefined;
  return { _tag: "factory", sessionId, nativeId, goesOn, isCopy, atHand, parentOfStanding };
};

const postFactoryQuestion = (
  site: WorkSite,
  question: AgentQuestion,
  provider: RegisteredProvider,
  plan: Extract<ConversationPlan, { readonly _tag: "factory" }>,
) => {
  const { run, stageId, client, folder } = site;
  const { thread } = question;
  const parentLink =
    plan.isCopy && thread !== undefined
      ? { parentSessionId: thread.sessionId, forkedFromTurn: thread.turn }
      : plan.parentOfStanding
        ? { parentSessionId: plan.parentOfStanding }
        : {};
  const modeField = plan.isCopy ? { mode: "fork" as const } : plan.goesOn || plan.nativeId !== undefined ? { mode: "resume" as const } : {};
  return patiently(
    client.upsertSession({
      sessionId: plan.sessionId,
      runId: run.id,
      attempt: run.attempts,
      stageId,
      protocol: provider.info.protocol,
      providerId: question.provider,
      nativeSessionId: plan.nativeId ?? plan.sessionId,
      workspacePath: folder,
      ...parentLink,
      status: "active",
    }),
  ).pipe(
    Effect.andThen(
      patiently(
        client.postAgentMessage(run.id, {
          attempt: run.attempts,
          sessionId: plan.sessionId,
          stageId,
          role: "user",
          ...modeField,
          contentText: question.prompt,
          metadataJson: FACTORY_QUESTION,
        }),
      ),
    ),
    Effect.andThen(patiently(client.getConversations(run.id))),
    Effect.result,
  );
};

const isSameAgentSession = (
  session: Conversations["sessions"][number] | undefined,
  providerId: string,
  provider: RegisteredProvider,
): boolean => {
  const answers = providerIdOf(session);
  if (answers !== undefined) return answers === providerId;
  if (session === undefined) return provider.info.id === "claude";
  return providerForProtocol(session.protocol) === provider;
};

/**
 * Ask an agent. The question joins the run's conversation, so an operator can read it and carry on
 * from it. An operator who wrote to this stage while the run waited is answered instead of the
 * factory's own question.
 */
export const askAgent = (site: WorkSite, question: AgentQuestion): Effect.Effect<Work<AgentAnswer>> =>
  Effect.suspend(() => {
    const own = new AbortController();
    const signal = AbortSignal.any([site.signal, own.signal]);
    return Effect.gen(function* () {
      const { run, stageId, client, folder } = site;
      const { provider: providerId, standing } = question;
      const provider = yield* resolveAgentProvider(client, providerId, stageId);
      if ("ok" in provider) return provider;

      const before = yield* Effect.all([ofEarlierRuns(client, standing?.goesOnFrom), patiently(client.getConversations(run.id))]).pipe(Effect.result);
      if (before._tag === "Failure") return unavailable("read the run's conversation")(before.failure);
      const [earlierRuns, ownBefore] = before.success;
      const withEarlier = (ownConversations: Conversations): Conversations =>
        standing ? joined(earlierRuns, ownConversations, MAX_STANDING_CHARS) : ownConversations;

      const initialAll = withEarlier(ownBefore);
      const plan = planConversation({
        conversations: withoutFailedTurns(initialAll),
        earlierRuns,
        question,
        stageId,
        provider,
        folder,
      });
      if ("ok" in plan) return plan;

      const asked = plan._tag === "factory" ? yield* postFactoryQuestion(site, question, provider, plan) : undefined;
      if (asked?._tag === "Failure") return unavailable("start the agent's conversation")(asked.failure);

      const everything = asked ? withEarlier(asked.success) : initialAll;
      const conversations = withoutFailedTurns(everything);
      const message =
        plan._tag === "operator"
          ? plan.operatorMessage
          : pendingOperatorTurn(conversations.messages.filter(({ session_id }) => session_id === plan.sessionId));
      if (message === undefined) {
        return failed({ retryable: true, errorSignature: "agent_turn_missing", errorMessage: "The question was not found in the run's conversation" });
      }

      const session = conversations.sessions.find(({ session_id }) => session_id === plan.sessionId);
      const sameAgent = isSameAgentSession(session, providerId, provider);
      const settings: WantedSettings = sameAgent ? { reasoning: question.reasoning, options: question.options } : {};
      const turn = yield* runAgentTurn({
        run,
        client,
        conversations: everything,
        message,
        earlier: plan._tag === "operator" ? plan.earlier : [],
        cutOff: plan._tag === "operator" ? question.cutOff : undefined,
        session,
        workspacePath: folder,
        signal,
        retryBaseMs: site.retryBaseMs,
        spendLimits: question.spendLimits,
        onSpend: question.onSpend,
        onNoPrice: question.onNoPrice,
        onUsed: question.onUsed,
        stage: {
          holdsGpu: site.holdsGpu,
          timeoutMs: (question.timeoutSec ?? AGENT_TIMEOUT_SEC) * 1000,
          model: sameAgent ? question.model : undefined,
          ...settings,
          tools: question.tools,
          answerSchema: question.answerSchema,
          replay: plan._tag === "factory" && plan.isCopy && !(plan.atHand && provider.capabilities.fork),
        },
      });
      if (turn.retryable && plan._tag === "operator") {
        for (const each of [...plan.earlier, plan.operatorMessage]) question.answering.delete(messageKeyOf(each));
      }
      const spend: Spend = { costMillicents: turn.costMillicents, providerId: turn.providerId };
      const choice = choiceOf({ instanceId: turn.providerId ?? providerId, model: turn.model, ...settings });
      if (turn.answer !== undefined) return { ok: true as const, value: { ...turn.answer, sessionId: plan.sessionId, choice }, spend };
      return failed({
        ...spend,
        errorSignature: turn.errorSignature ?? "agent_error_result",
        errorMessage: turn.errorMessage ?? "The agent gave no answer",
        ...(turn.retryable ? { retryable: true } : {}),
      });
    }).pipe(Effect.onInterrupt(() => Effect.sync(() => own.abort())));
  });

const CommandSpend = Schema.Struct({ costMillicents: Schema.optional(Schema.Json), providerId: Schema.optional(Schema.String) });
const isCost = Schema.is(Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))));
const decodeSpend = Schema.decodeUnknownOption(Schema.fromJsonString(CommandSpend));

/** What a command says it spent: `costMillicents` and `providerId` in the JSON object it prints. */
const reportedSpend = ({ run, stageId }: WorkSite, output: string, spends: string | undefined): Effect.Effect<Spend> =>
  Effect.suspend(() => {
    const { costMillicents, providerId } = Option.getOrElse(decodeSpend(output), (): typeof CommandSpend.Type => ({}));
    if (isCost(costMillicents)) return Effect.succeed({ costMillicents: Math.ceil(costMillicents), providerId: providerId ?? spends });
    const said = costMillicents === undefined ? Effect.void : Effect.logWarning(`A command of step "${stageId}" of run ${run.id} says it cost ${JSON.stringify(costMillicents)}, which is no amount. That is not counted`);
    return Effect.as(said, { providerId });
  });

/** How much of what a command prints is read for its cost, also when it is too long to be the step's value. */
const MAX_READ_CHARS = 16 * MAX_ENTRY_VALUE_CHARS;

/** Run a command in the run's folder and answer what it printed. */
export const runCommand = (
  site: WorkSite,
  { command: [bin, ...args], stdin, timeoutSec = COMMAND_TIMEOUT_SEC, hungAfterSec, spends, onCutShort, onUsed }: CommandRun & {
    /** Told what the command had said it spent when it was stopped before its end. */
    readonly onCutShort?: ((spend: Spend) => Effect.Effect<void>) | undefined;
    /** Told when the command was to buy something and has not said for how much, so that it does not pass for free. */
    readonly onUsed?: ((usage: StepUsage) => void) | undefined;
  },
): Effect.Effect<Work<string>> =>
  Effect.gen(function* () {
    const { run, stageId, holdsGpu } = site;
    const startedAt = Date.now();
    const tellUnpriced = ({ costMillicents, providerId }: Spend, ok: boolean): void => {
      if (spends !== undefined && costMillicents === undefined) onUsed?.({ providerId: providerId ?? spends, authMode: "unknown", ok, durationMs: Date.now() - startedAt });
    };
    let output = "";
    const end = yield* runProcess({
      process: {
        bin,
        args,
        env: {
          ...buildSanitizedOAuthEnv(programEnvironment(holdsGpu)),
          FACTORIFY_RUN_ID: run.id,
          FACTORIFY_STAGE_ID: stageId,
          FACTORIFY_ATTEMPT: String(run.attempts),
        },
        ...(stdin === undefined ? {} : { stdinText: stdin }),
      },
      cwd: site.folder,
      timeoutMs: timeoutSec * 1000,
      signal: site.signal,
      onStdout: (piece) => {
        if (output.length <= MAX_READ_CHARS) output += piece;
      },
    }).pipe(
      hungAfterSec === undefined ? identity : Effect.provideService(HangLimit, { afterMs: hungAfterSec * 1000 }),
      Effect.onInterrupt(() =>
        Effect.flatMap(reportedSpend(site, output, spends), (spend) => {
          tellUnpriced(spend, false);
          return onCutShort?.(spend) ?? Effect.void;
        }),
      ),
    );
    if (end === null) return failed({ errorSignature: "lease_lost", errorMessage: "The attempt was stopped before the command started" });
    const spend = yield* reportedSpend(site, output, spends);
    const isCut = end.timedOut || end.hungAfterMs !== undefined;
    if (end.exitCode !== null) tellUnpriced(spend, end.exitCode === 0 && !isCut);
    if (end.exitCode === 0 && !isCut) {
      return output.length > MAX_ENTRY_VALUE_CHARS
        ? failed({ ...spend, errorSignature: "output_too_long", errorMessage: `The command printed over ${MAX_ENTRY_VALUE_CHARS} characters; keep large output in a file` })
        : { ok: true as const, value: output.trim(), spend };
    }
    const why = end.stderr.trim() || output.trim().slice(-1000);
    const signal = isCut ? undefined : FROM_OUTSIDE.find((each) => exitCodeOf(null, each) === end.exitCode);
    const stopped = end.hungAfterMs !== undefined ? hungFor(end.hungAfterMs) : end.timedOut ? `was stopped after ${timeoutSec} s` : signal && `was ended by ${signal}`;
    const mayHavePaid = spends !== undefined || Boolean(spend.costMillicents);
    return failed({
      ...spend,
      ...(end.exitCode === EXIT_TRY_AGAIN || ((signal || end.hungAfterMs !== undefined) && !mayHavePaid) ? { retryable: true } : {}),
      errorSignature: end.exitCode === null ? "command_not_started" : end.hungAfterMs !== undefined ? "command_hung" : end.timedOut ? "command_timeout" : `command_exit_${end.exitCode}`,
      errorMessage: stopped ? `${bin} ${stopped}. ${why}`.trim() : `${bin}: ${why || `it ended with ${end.exitCode} and did not say why`}`,
    });
  });

const MAX_NAME_CHARS = 150;

/** A file's published name: whose it is, its own name, and a mark of its content, since several could share both. */
const publishedName = (stageId: string, file: string, mark: string): string => {
  const extension = extname(file).replaceAll(/[^\w.]+/g, "").slice(0, 16);
  const stem = `${stageId}-${basename(file, extname(file))}`.replaceAll(/[^\w.-]+/g, "-").replaceAll(/\.{2,}/g, ".").slice(0, MAX_NAME_CHARS);
  return `${stem}-${mark}${extension}`;
};

/** Copy a file into a folder under the name its content gives it. The hash and size are the copy's, as the file itself may still change. */
const keepCopy = (file: string, folder: string, nameOf: (sha256: string) => string): Effect.Effect<Omit<Artifact, "mimeType">, string> =>
  keepFile(
    folder,
    Effect.fnUntraced(function* (partial) {
      const { size: bytes } = yield* Effect.try({
        try: () => {
          copyFileSync(file, partial);
          return statSync(partial);
        },
        catch: String,
      });
      const sha256 = yield* sha256OfFile(partial);
      return { name: nameOf(sha256), sha256, bytes };
    }),
  ).pipe(Effect.map(({ path, sha256, bytes }) => ({ uri: `file://${path}`, sha256, bytes })));

/**
 * Publish a file from the run's folder: to R2, into the artifacts folder this worker shares with the
 * control plane, or else through the control plane itself.
 */
export const publishFile = (site: WorkSite, file: string): Effect.Effect<Work<Artifact>> =>
  Effect.gen(function* () {
    const { run, stageId, folder, runtime, client } = site;
    const real = yield* Effect.try({
      try: () => {
        const path = realpathSync(resolve(folder, file));
        return path.startsWith(`${realpathSync(folder)}${sep}`) && statSync(path).isFile() ? path : undefined;
      },
      catch: () => undefined,
    }).pipe(Effect.orElseSucceed(() => undefined));
    if (real === undefined) {
      return failed({ errorSignature: "artifact_missing", errorMessage: `"${stageId}" did not leave the file "${file}" in its folder` });
    }
    const unreadable = (why: string) => failed({ errorSignature: "artifact_unreadable", errorMessage: `Could not read "${file}": ${why}` });
    const readable = yield* Effect.try({ try: () => accessSync(real, constants.R_OK), catch: String }).pipe(Effect.result);
    if (readable._tag === "Failure") return unreadable(readable.failure);
    const mimeType = mimeTypeOf(real);
    // The control plane refuses to change a file it has.
    const nameOf = (sha256: string) => publishedName(stageId, file, sha256.slice(0, 12));
    const published = (artifact: Artifact) => ({ ok: true as const, value: artifact, spend: {} });
    /** Tell the control plane of a file it did not receive itself, for as long as the step's outcome is tried. */
    const recorded = (artifact: Artifact): Effect.Effect<Work<Artifact>> =>
      patiently(client.recordFile({ runId: run.id, attempt: run.attempts, ...artifact }), outcomeRetries(site.retryBaseMs)).pipe(
        // An older control plane has no such operation, and records the file that the step returns.
        Effect.catchIf(({ status }) => status === 404, () => Effect.void),
        Effect.match({
          onSuccess: () => published(artifact),
          onFailure: (err) =>
            failed({ retryable: isTransient(err), errorSignature: "artifact_not_recorded", errorMessage: `Could not tell the control plane of "${file}": ${err.message}` }),
        }),
      );

    if (runtime.r2 === undefined && runtime.artifactsRoot !== undefined) {
      const kept = yield* keepCopy(real, join(resolve(runtime.artifactsRoot), run.id, attemptFolder(run.attempts)), nameOf).pipe(Effect.result);
      return kept._tag === "Success"
        ? yield* recorded({ ...kept.success, mimeType })
        : failed({ retryable: true, errorSignature: "artifact_not_copied", errorMessage: `Could not copy "${file}" to the artifacts folder: ${kept.failure}` });
    }

    const { size: bytes } = statSync(real);
    const hashed = yield* sha256OfFile(real).pipe(Effect.result);
    if (hashed._tag === "Failure") return unreadable(hashed.failure);
    const sha256 = hashed.success;
    const facts = { sha256, mimeType, bytes };
    const name = nameOf(sha256);
    if (runtime.r2 !== undefined) {
      const upload = putR2File({ cfg: runtime.r2, key: publishedR2Key({ runId: run.id, folder: attemptFolder(run.attempts), name }), path: real, sha256, bytes, contentType: mimeType }).pipe(
        Effect.mapError(({ message, status }) => new WorkerClientError({ endpoint: "r2", message, ...(status === undefined ? {} : { status }) })),
      );
      const sent = yield* patiently(upload, outcomeRetries(site.retryBaseMs)).pipe(Effect.result);
      return sent._tag === "Success"
        ? yield* recorded({ uri: sent.success.uri, ...facts })
        : failed({ retryable: isTransient(sent.failure), errorSignature: "r2_backup_failed", errorMessage: `Could not upload "${file}": ${sent.failure.message}` });
    }
    const uploaded = yield* patiently(client.uploadFile({ runId: run.id, attempt: run.attempts, name, path: real, ...facts }), outcomeRetries(site.retryBaseMs)).pipe(Effect.result);
    return uploaded._tag === "Success"
      ? published(uploaded.success)
      : failed({
          retryable: isTransient(uploaded.failure),
          errorSignature: "artifact_upload_failed",
          errorMessage: `Could not send "${file}" to the control plane: ${uploaded.failure.message}`,
        });
  });

/** Remove intermediate published artifacts of the run from R2, local storage and artifact records, keeping only `keepUris` and attachments. */
export const pruneFiles = (site: WorkSite, keepUris: ReadonlyArray<string>): Effect.Effect<Work<{ readonly removed: number; readonly freedBytes: number }>> =>
  patiently(site.client.pruneFiles({ runId: site.run.id, attempt: site.run.attempts, keepUris }), outcomeRetries(site.retryBaseMs)).pipe(
    // An older control plane has no prune endpoint; never fail a finished run over cleanup.
    Effect.catchIf(({ status }) => status === 404, () => Effect.succeed({ ok: true as const, removed: 0, freedBytes: 0 })),
    Effect.match({
      onSuccess: ({ removed, freedBytes }) => ({ ok: true as const, value: { removed, freedBytes }, spend: {} }),
      onFailure: (err) =>
        failed({
          retryable: isTransient(err),
          errorSignature: "artifact_prune_failed",
          errorMessage: `Could not prune intermediate artifacts: ${err.message}`,
        }),
    }),
  );
