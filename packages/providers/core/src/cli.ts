/** Agents run as one program per turn: it is given the prompt and prints JSON lines, until it exits or says that the turn is over. */
import { Effect } from "effect";
import type { AgentProcess, AgentProvider, ProviderCapabilities, ProviderInfo, ProviderInstance, TurnRequest, TurnResult } from "./contract";
import { TurnFailure } from "./contract";
import { type AgentVariables, agentEnvironment, configuredKey, type IsolatedHome, type ProgramSignIn, programSignIn } from "./environment";
import { imagesRefused, reasonOf, toolsRefused, turnFailure } from "./failure";
import { isInstalled, modelsFolder } from "./files";
import { modelsPerInstance } from "./instance";
import { type OptionDescriptor, type ProviderModel, settingsFor, type TurnSettings } from "./model";
import { type ProcessEnd, type ProcessInput, runProcess } from "./process";
import { type AgentLine, type LineEvents, readStreamLine, type TurnOutput } from "./stream-line";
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
  /** Where the key is used, when that is not the vendor's own address. */
  readonly baseUrl?: string | undefined;
  /** The agent's session folder inside an isolated home, when it keeps one. */
  readonly sessionDir?: string | undefined;
  /** The turn's tools, for an agent that can be lent some. The token is in its environment (TOOLS_TOKEN). */
  readonly tools?: Pick<ToolServer, "url" | "names"> | undefined;
  /** The file in an isolated home that connects the agent to them, when it needs one. */
  readonly toolConfig?: string | undefined;
}

interface AgentProgram extends AgentVariables {
  readonly info: ProviderInfo;
  readonly capabilities: Omit<ProviderCapabilities, "images">;
  readonly bin: string;
  readonly signIn: ProgramSignIn;
  /** The model a turn names, as the program knows it. */
  readonly chosenModel: (model: string) => string | undefined;
  /** How to ask the program which models it has. It must not start a turn. */
  readonly listModels?: {
    readonly start: Pick<AgentProcess, "args" | "stdinText">;
    /** Undefined when the program printed no list. */
    readonly read: (stdout: string) => ReadonlyArray<ProviderModel> | undefined;
  };
  readonly fallbackOptions?: ReadonlyArray<OptionDescriptor>;
  readonly turn: (turn: CliTurn) => Pick<AgentProcess, "args" | "stdinText"> & { readonly env?: AgentProcess["env"] };
  /** A home for background use, seeded from the user's own; absent when the program needs the real one. */
  readonly isolateHome?: (realHome: string, isolatedHome: string) => IsolatedHome;
}

/** A program whose turn is over when it exits. */
export interface CliAgent extends AgentProgram {
  /** What a line of the program's own output says; undefined when the line is not one of its own. */
  readonly readLine: (line: AgentLine, turnId: string, seq: number) => LineEvents | undefined;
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
export const turnProcess = (agent: AgentProgram, request: TurnRequest, settings: TurnSettings = {}, tools?: ToolServer): AgentProcess => {
  const { setup, host, model, prompt, conversation } = request;
  const isolated = agent.isolateHome?.(host.home, host.isolatedHome);
  const apiKey = configuredKey(setup);
  const command = agent.turn({
    model: agent.chosenModel(model),
    settings,
    prompt,
    nativeSessionId: conversation?.nativeSessionId,
    fork: conversation?.fork,
    apiKey,
    ...(apiKey && setup.baseUrl ? { baseUrl: setup.baseUrl } : {}),
    sessionDir: isolated?.sessionDir,
    tools,
    toolConfig: isolated?.toolConfig,
  });
  const env = { ...agentEnvironment(agent, setup, host.env, isolated), ...command.env };
  return { bin: setup.binaryPath || agent.bin, ...command, env: tools ? tools.within(env) : env };
};

/** Why a program that could not be started or that ended early failed its turn. */
export const crashOf = (displayName: string, bin: string, end: ProcessEnd | null, log: TurnLog): TurnFailure => {
  if (end === null) return turnFailure("interrupted", "The turn was stopped before it began");
  const facts = log.facts();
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
  if (end === null || end.exitCode !== 0) return crashOf(displayName, bin, end, log);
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
  if (isOver) return turnOutcome(displayName, bin, end && { ...end, exitCode: 0, stderr: log.error().message ? "" : end.stderr }, log);
  const outcome = turnOutcome(displayName, bin, end, log);
  if (outcome instanceof TurnFailure) return outcome;
  return turnFailure("failed", `${displayName} ended before its turn was over`, { ...log.facts(), said: outcome.text, exitCode: 0 });
};

const LISTING_TIMEOUT_MS = 20_000;

/** Make the folders a program needs before it starts. */
export const prepared = <A>(displayName: string, prepare: () => A): Effect.Effect<A, TurnFailure> =>
  Effect.try({ try: prepare, catch: (err) => turnFailure("failed", `Could not prepare ${displayName}'s folders: ${String(err)}`) });

const askForModels = (agent: AgentProgram, { setup, host }: ProviderInstance): Effect.Effect<ReadonlyArray<ProviderModel>, TurnFailure> =>
  Effect.gen(function* () {
    const { listModels } = agent;
    if (listModels === undefined) return [];
    const { process, cwd } = yield* prepared(agent.info.displayName, () => {
      const env = agentEnvironment(agent, setup, host.env, agent.isolateHome?.(host.home, host.isolatedHome));
      return { process: { bin: setup.binaryPath || agent.bin, ...listModels.start, env }, cwd: modelsFolder(host) };
    });
    let stdout = "";
    const end = yield* runProcess({ process, cwd, timeoutMs: LISTING_TIMEOUT_MS, onStdout: (text) => (stdout += text) });
    const complaint = end?.stderr.trim().slice(0, 500);
    return (
      listModels.read(stdout) ??
      (yield* turnFailure("crashed", `${agent.info.displayName} did not list its models${complaint ? `: ${complaint}` : ""}`, {
        retryable: end?.exitCode !== null,
      }))
    );
  });

export const cliProvider = (agent: CliAgent | TalkingAgent): AgentProvider => {
  const models = modelsPerInstance((instance) => askForModels(agent, instance));
  const { info, fallbackOptions } = agent;
  const converse = (request: TurnRequest, settings: TurnSettings, tools: ToolServer | undefined) =>
    Effect.gen(function* () {
      const process = yield* prepared(info.displayName, () => turnProcess(agent, request, settings, tools));
      const log = makeTurnLog(request.onOutput);
      let seq = 0;
      let input: ProcessInput | undefined;
      let isOver = false;
      const lines = lineReader((line) => {
        seq += 1;
        if ("readLine" in agent) return log.add(readStreamLine(agent.readLine, line, request.turnId, seq));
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
      const outcome =
        "hear" in agent ? talkOutcome(info.displayName, process.bin, end, log, isOver) : turnOutcome(info.displayName, process.bin, end, log);
      return outcome instanceof TurnFailure ? yield* outcome : outcome;
    });
  const runTurn = (request: TurnRequest) =>
    Effect.gen(function* () {
      const refused = imagesRefused(info.displayName, request.images) ?? (agent.capabilities.tools ? undefined : toolsRefused(info.displayName, request.tools));
      if (refused) return yield* refused;
      const settings = yield* settingsFor({ displayName: info.displayName, models: models(request), fallbackOptions }, agent.chosenModel(request.model), request);
      return yield* withTools(info.displayName, request.tools, (tools) => converse(request, settings, tools));
    });
  return {
    info,
    capabilities: { ...agent.capabilities, images: false },
    signIn: programSignIn(agent.bin, agent.homeVariable, agent.signIn),
    missingSetup: () => undefined,
    isPresent: ({ setup, host }) => Effect.sync(() => isInstalled(setup.binaryPath || agent.bin, host.env)),
    models,
    fallbackOptions,
    runTurn,
  };
};
