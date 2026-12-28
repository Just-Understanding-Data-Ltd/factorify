/** Agents run as one program per turn: it is given the prompt and prints JSON lines, until it exits or says that the turn is over. */
import { Effect, type Schema } from "effect";
import { schemaToHoldTo } from "./answer-schema";
import type { AgentProcess, AgentProvider, ProviderCapabilities, ProviderInfo, ProviderInstance, TurnRequest, TurnResult } from "./contract";
import { TurnFailure } from "./contract";
import { type AgentVariables, agentEnvironment, configuredKey, type IsolatedHome, noOtherAddress, type ProgramSignIn, programSignIn } from "./environment";
import { reasonOf, turnFailure } from "./failure";
import { isInstalled, modelsFolder } from "./files";
import { hungFor } from "./hang-watch";
import { modelsPerInstance } from "./instance";
import { countsTowards, type OptionDescriptor, type ProviderLimit, type ProviderModel, settingsFor, type TurnSettings } from "./model";
import { type ProcessEnd, type ProcessInput, runProcess } from "./process";
import type { TurnOutput } from "./stream-line";
import { type ToolServer, withTools } from "./tool-server";
import { lineReader, makeTurnLog, type TurnLog } from "./turn-log";

export interface CliTurn {
  /** Absent to let the program choose. */
  readonly model: string | undefined;
  /** Checked against the model's own descriptors, and named by their ids. */
  readonly settings: TurnSettings;
  readonly prompt: string;
  readonly nativeSessionId?: string | undefined;
  readonly fork?: boolean | undefined;
  readonly apiKey?: string | undefined;
  /** The agent's session folder inside an isolated home, when it keeps one. */
  readonly sessionDir?: string | undefined;
  /** The turn's tools, for an agent that can be lent some. The token is in its environment (TOOLS_TOKEN). */
  readonly tools?: Pick<ToolServer, "url" | "names"> | undefined;
  /** The file in an isolated home that connects the agent to them, when it needs one. */
  readonly toolConfig?: string | undefined;
  /** The JSON Schema to hold the agent to, for a program that can do that. */
  readonly answerSchema?: Schema.JsonObject | undefined;
}

/** What is known of a program, however it is talked to. */
interface ProgramFacts extends Pick<AgentVariables, "homeVariable"> {
  readonly info: ProviderInfo;
  readonly capabilities: ProviderCapabilities;
  readonly bin: string;
  readonly signIn: ProgramSignIn;
  /** The model a turn names, as the program knows it. */
  readonly chosenModel: (model: string) => string | undefined;
  readonly fallbackOptions?: ReadonlyArray<OptionDescriptor>;
}

/** A command by which a program tells something of itself. It must not start a turn. */
interface Question<Answer> {
  readonly start: Pick<AgentProcess, "args" | "stdinText">;
  /** Undefined when what the program printed is no answer. */
  readonly read: (stdout: string) => Answer | undefined;
}

/** The home of an agent for one turn, which may be the turn's own. */
export interface TurnHome extends IsolatedHome {
  /** Does away with what was made for this turn alone, once its program is gone. */
  readonly clear?: (() => void) | undefined;
}

interface AgentProgram extends AgentVariables, ProgramFacts {
  /** Which models it has. */
  readonly listModels?: Question<ReadonlyArray<ProviderModel>>;
  /** What is left of its subscription's limits. */
  readonly limits?: Question<ReadonlyArray<ProviderLimit>>;
  readonly turn: (turn: CliTurn) => Pick<AgentProcess, "args" | "stdinText">;
  /** A home for background use, seeded from the user's own; absent when the program needs the real one. */
  readonly isolateHome?: (realHome: string, isolatedHome: string, tools?: ToolServer) => TurnHome;
}

/** A program whose turn is over when it exits. */
export interface CliAgent extends AgentProgram {
  /** What a line of its output says of the turn. */
  readonly readLine: (line: string, turnId: string, seq: number) => TurnOutput;
}

export interface Heard extends TurnOutput {
  /** To write back to the program at once. */
  readonly reply?: string;
  /** Nothing more will come of this turn. */
  readonly isOver?: boolean;
}

/** A program that is talked to: its input stays open after `stdinText`, until it says that the turn is over. */
export interface TalkingAgent extends AgentProgram {
  readonly hear: (line: string, turnId: string, seq: number) => Heard;
}

/** The program that runs one turn, with settings its model is known to take. */
export const turnProcess = (agent: AgentProgram, request: TurnRequest, settings: TurnSettings = {}, tools?: ToolServer): AgentProcess & Pick<TurnHome, "clear"> => {
  const { setup, host, model, prompt, conversation } = request;
  const isolated = agent.isolateHome?.(host.home, host.isolatedHome, tools);
  const command = agent.turn({
    model: agent.chosenModel(model),
    settings,
    prompt,
    nativeSessionId: conversation?.nativeSessionId,
    fork: conversation?.fork,
    apiKey: configuredKey(setup),
    sessionDir: isolated?.sessionDir,
    tools,
    toolConfig: isolated?.toolConfig,
    answerSchema: schemaToHoldTo(request.answerSchema),
  });
  const env = agentEnvironment(agent, setup, host.env, isolated);
  return { bin: setup.binaryPath || agent.bin, ...command, env: tools ? tools.within(env) : env, clear: isolated?.clear };
};

/** Why a program that could not be started or that ended early failed its turn. */
export const crashOf = (displayName: string, bin: string, end: ProcessEnd | null, log: TurnLog): TurnFailure => {
  if (end === null) return turnFailure("interrupted", "The turn was stopped before it began");
  const facts = log.facts();
  if (end.hungAfterMs !== undefined) return turnFailure("timed_out", `${displayName} ${hungFor(end.hungAfterMs)}`, { ...facts, exitCode: end.exitCode ?? 1 });
  if (end.exitCode === null) {
    // Another try finds the same missing program.
    return turnFailure("crashed", end.stderr, { ...facts, retryable: false, exitCode: 1, said: `Failed to start ${bin} (${displayName}): ${end.stderr}` });
  }
  const stderr = end.stderr.trim();
  const { message, rateLimited } = log.error();
  const complaint = stderr || message;
  const said = log.answer() || message || stderr || `${displayName} ended without an answer`;
  return turnFailure(rateLimited ? "rate_limited" : (reasonOf(`${message}\n${stderr}`) ?? "crashed"), complaint || said, {
    ...facts,
    said,
    exitCode: end.exitCode,
  });
};

/** How a turn whose program has ended went. A program can report a usage limit or an error and still exit 0. */
export const turnOutcome = (displayName: string, bin: string, end: ProcessEnd | null, log: TurnLog): TurnFailure | TurnResult => {
  if (end === null || end.exitCode !== 0 || end.hungAfterMs !== undefined) return crashOf(displayName, bin, end, log);
  const { message, rateLimited, turnFailed } = log.error();
  const facts = log.facts();
  const text = log.answer();
  if (rateLimited || turnFailed) {
    const said = text || message;
    return turnFailure(rateLimited ? "rate_limited" : (reasonOf(message) ?? "failed"), end.stderr || message || said, { ...facts, said, exitCode: 0 });
  }
  if (text) return { ...facts, text };
  const complaint = message || end.stderr.trim();
  return turnFailure(reasonOf(complaint) ?? "failed", complaint || `${displayName} ended without an answer`, { ...facts, exitCode: 0 });
};

/** The same for a program that says itself when its turn is over: how it leaves after that does not matter. */
const talkOutcome = (displayName: string, bin: string, end: ProcessEnd | null, log: TurnLog, isOver: boolean): TurnFailure | TurnResult => {
  // What it said about the turn comes before any warnings it printed.
  if (isOver) return turnOutcome(displayName, bin, end && { ...end, exitCode: 0, hungAfterMs: undefined, stderr: log.error().message ? "" : end.stderr }, log);
  const outcome = turnOutcome(displayName, bin, end, log);
  if (outcome instanceof TurnFailure) return outcome;
  return turnFailure("failed", `${displayName} ended before its turn was over`, { ...log.facts(), said: outcome.text, exitCode: 0 });
};

const QUESTION_TIMEOUT_MS = 20_000;

/** Make the folders a program needs before it starts. */
export const prepared = <A>(displayName: string, prepare: () => A): Effect.Effect<A, TurnFailure> =>
  Effect.try({ try: prepare, catch: (err) => turnFailure("failed", `Could not prepare ${displayName}'s folders: ${String(err)}`) });

/** Ask an instance's program. `silence` is what it did when there is no answer. */
const askProgram =
  <Answer>(agent: AgentProgram, { start, read }: Question<Answer>, silence: string) =>
  ({ setup, host }: ProviderInstance): Effect.Effect<Answer, TurnFailure> =>
    Effect.gen(function* () {
      const { displayName } = agent.info;
      const { process, cwd } = yield* prepared(displayName, () => {
        const env = agentEnvironment(agent, setup, host.env, agent.isolateHome?.(host.home, host.isolatedHome));
        return { process: { bin: setup.binaryPath || agent.bin, ...start, env }, cwd: modelsFolder(host) };
      });
      let stdout = "";
      const end = yield* runProcess({ process, cwd, timeoutMs: QUESTION_TIMEOUT_MS, onStdout: (text) => (stdout += text) });
      const complaint = end?.stderr.trim().slice(0, 500);
      return (
        read(stdout) ??
        (yield* turnFailure("crashed", `${displayName} ${silence}${complaint ? `: ${complaint}` : ""}`, { retryable: end?.exitCode !== null }))
      );
    });

/** Whether an instance's program is on its machine. */
export const isProgramHere =
  (bin: string) =>
  ({ setup, host }: ProviderInstance): Effect.Effect<boolean> =>
    Effect.sync(() => isInstalled(setup.binaryPath || bin, host.env));

/** A provider that starts a program for each turn. `converse` runs one, with settings its model is known to take. */
export const programProvider = (
  program: ProgramFacts & {
    readonly missingSetup?: AgentProvider["missingSetup"];
    readonly listModels: AgentProvider["models"];
    readonly limits?: AgentProvider["limits"];
    readonly converse: (request: TurnRequest, settings: TurnSettings, tools: ToolServer | undefined) => Effect.Effect<TurnResult, TurnFailure>;
  },
): AgentProvider => {
  const { info, capabilities, bin, fallbackOptions, limits, missingSetup = () => undefined } = program;
  const { displayName } = info;
  const models = modelsPerInstance(program.listModels);
  // A key pays for each turn by itself, whatever is left of a subscription.
  const remaining = limits && ((instance: ProviderInstance) => (configuredKey(instance.setup) === undefined ? limits(instance) : Effect.succeed([])));
  /**
   * A program whose subscription is used up may end its turn without a word of that. Its limits say it, so that the
   * turn is waited for, or somebody else is asked, as after a limit that the program told itself.
   */
  const orAtItsLimit = (failure: TurnFailure, request: TurnRequest): Effect.Effect<never, TurnFailure> => {
    if (remaining === undefined || (failure.reason !== "failed" && failure.reason !== "crashed")) return Effect.fail(failure);
    return Effect.all([remaining(request), models(request)]).pipe(
      Effect.map(([left, offered]) => left.some((limit) => limit.remainingPct <= 0 && countsTowards(limit, request.model, offered))),
      Effect.orElseSucceed(() => false),
      Effect.flatMap((isUsedUp) => {
        const { message, said, exitCode, nativeSessionId, costMillicents } = failure;
        return Effect.fail(isUsedUp ? turnFailure("rate_limited", message, { said, exitCode, nativeSessionId, costMillicents }) : failure);
      }),
    );
  };
  return {
    info,
    capabilities,
    signIn: programSignIn(bin, program.homeVariable, program.signIn),
    missingSetup,
    isPresent: isProgramHere(bin),
    models,
    limits: remaining,
    fallbackOptions,
    runTurn: (request) =>
      Effect.gen(function* () {
        const settings = yield* settingsFor({ displayName, models: models(request), fallbackOptions }, program.chosenModel(request.model), request);
        const turn = withTools(displayName, request.tools, (tools) => program.converse(request, settings, tools));
        return yield* Effect.catch(turn, (failure) => orAtItsLimit(failure, request));
      }),
  };
};

/** Run a turn's program to its end, making out what it says. */
const converseWith = (agent: CliAgent | TalkingAgent, request: TurnRequest, process: AgentProcess): Effect.Effect<TurnResult, TurnFailure> =>
  Effect.gen(function* () {
    const { displayName } = agent.info;
    const log = makeTurnLog(request.onOutput);
    let seq = 0;
    let input: ProcessInput | undefined;
    let isOver = false;
    const lines = lineReader((line) => {
      seq += 1;
      if ("readLine" in agent) return log.add(agent.readLine(line, request.turnId, seq));
      const { reply, isOver: ends, ...output } = agent.hear(line, request.turnId, seq);
      log.add(output);
      if (reply !== undefined) input?.write(reply);
      if (!ends) return;
      isOver = true;
      input?.end();
    });
    const end = yield* runProcess({
      process,
      cwd: request.workspacePath,
      onStdout: lines.push,
      onStart: "hear" in agent ? (opened) => (input = opened) : undefined,
    });
    lines.end();
    const outcome = "hear" in agent ? talkOutcome(displayName, process.bin, end, log, isOver) : turnOutcome(displayName, process.bin, end, log);
    return outcome instanceof TurnFailure ? yield* outcome : outcome;
  });

export const cliProvider = (agent: CliAgent | TalkingAgent): AgentProvider => {
  const { displayName } = agent.info;
  return programProvider({
    ...agent,
    missingSetup: (setup) => noOtherAddress(displayName, setup),
    listModels: agent.listModels ? askProgram(agent, agent.listModels, "did not list its models") : () => Effect.succeed([]),
    limits: agent.limits && askProgram(agent, agent.limits, "did not say what is left of its limits"),
    converse: (request, settings, tools) =>
      Effect.acquireUseRelease(
        prepared(displayName, () => turnProcess(agent, request, settings, tools)),
        (process) => converseWith(agent, request, process),
        ({ clear }) => Effect.ignore(Effect.try(() => clear?.()), { log: "Warn" }),
      ),
  });
};
