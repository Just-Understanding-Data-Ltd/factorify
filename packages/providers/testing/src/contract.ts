import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "@effect/vitest";
import {
  type AgentProvider,
  boundedTurn,
  languageModelOf,
  type OptionDescriptor,
  type ProviderInstance,
  type ProviderLimit,
  type ProviderModel,
  REASONING_LEVELS,
  type TurnFailure,
  type TurnOutput,
  type TurnRequest,
  type TurnResult,
  type TurnTool,
  type WantedSettings,
} from "@factorify/provider-core";
import { HangLimit } from "@factorify/provider-core/node";
import { Effect, Fiber, Latch, Result, Schema } from "effect";
import { LanguageModel } from "effect/ai";
import { ANSWER, FORBIDDEN_SETTINGS, GIVEN_TOOL, type Scene, SOMETHING_BROKE, type StandIn } from "./stand-in";

const SECRET = "a-secret-of-the-host";
/** Never passed to an agent, whatever agent it is. */
const HOST_SECRETS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "FACTORIFY_WORKER_TOKEN",
  "FACTORIFY_OPERATOR_TOKEN",
  "FACTORIFY_SECRETS_KEY",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "ELEVENLABS_API_KEY",
  "RESEND_API_KEY",
];
const ORIGINAL = "conv-original";
const OPERATOR_KEY = "a-key-the-operator-set";

export type MakeStandIn = (scene: Scene, dir: string) => StandIn | Effect.Effect<StandIn>;

export interface TurnTrial extends StandIn {
  /** The user's home, which a turn must leave as it was. */
  readonly home: string;
  readonly workspacePath: string;
  readonly outputs: ReadonlyArray<TurnOutput>;
  readonly instance: ProviderInstance;
  /** Run the turn to its end. */
  readonly run: () => Effect.Effect<Result.Result<TurnResult, TurnFailure>>;
  readonly turn: Effect.Effect<TurnResult, TurnFailure>;
}

/** Why a turn failed, when it must have. */
export const failureOf = (ended: Result.Result<TurnResult, TurnFailure>): TurnFailure =>
  Result.isFailure(ended) ? ended.failure : expect.unreachable("the turn should have failed");

/** A folder of the test's own, gone when it ends. */
export const temporaryFolder = (): string => {
  const folder = mkdtempSync(join(tmpdir(), "factorify-provider-"));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
};

export type RequestChanges = Partial<Omit<TurnRequest, "host">> & {
  readonly env?: Readonly<Record<string, string>>;
  /** The folder that holds the homes and the workspace, for turns on the same machine. */
  readonly machine?: string;
};

/** A first turn that says hello, on a machine of its own. */
export const turnRequest = ({ env, machine = temporaryFolder(), ...changes }: RequestChanges = {}): TurnRequest => {
  const host = { env: { ...env }, home: join(machine, "home"), isolatedHome: join(machine, "isolated") };
  const workspacePath = join(machine, "workspace");
  for (const folder of [host.home, host.isolatedHome, workspacePath]) mkdirSync(folder, { recursive: true });
  return { turnId: "turn_1", model: "auto", prompt: "Say hello", workspacePath, setup: {}, onOutput: () => undefined, ...changes, host };
};

/** Put one turn to a provider, with a stand-in playing the scene. */
export const tryTurn = (provider: AgentProvider, standIn: MakeStandIn, scene: Scene, changes: RequestChanges = {}): Effect.Effect<TurnTrial> => Effect.gen(function* () {
  const made = standIn(scene, temporaryFolder());
  const agent = Effect.isEffect(made) ? yield* made : made;
  const outputs: Array<TurnOutput> = [];
  const request = turnRequest({
    onOutput: (output) => outputs.push(output),
    ...changes,
    env: { PATH: process.env["PATH"] ?? "", ...changes.env },
    setup: { ...agent.setup, ...changes.setup },
  });
  agent.prepare?.(request);
  const turn = provider.runTurn(request);
  return { ...agent, instance: request, home: request.host.home, workspacePath: request.workspacePath, outputs, turn, run: () => Effect.result(turn) };
});

/** What a provider that can tell its limits says of them. */
export const limitsOf = (provider: AgentProvider, { instance }: TurnTrial): Effect.Effect<Result.Result<ReadonlyArray<ProviderLimit>, TurnFailure>> =>
  Effect.result(provider.limits?.(instance) ?? Effect.die(`${provider.info.displayName} cannot tell its limits`));

const filesIn = (folder: string): ReadonlyArray<string> => readdirSync(folder, { recursive: true, encoding: "utf8" }).sort();

/** Who may read each file of a turn's folders that holds a text, as chmod has it. */
const readersOf = ({ home, instance, workspacePath }: TurnTrial, text: string): ReadonlyArray<string> =>
  [home, instance.host.isolatedHome, workspacePath]
    .flatMap((folder) => filesIn(folder).map((name) => join(folder, name)))
    .filter((path) => lstatSync(path).isFile() && readFileSync(path, "utf8").includes(text))
    .map((path) => (lstatSync(path).mode & 0o777).toString(8));

const decodeStart = Schema.decodeSync(Schema.fromJsonString(Schema.Struct({ args: Schema.Array(Schema.String) })));
/** The arguments its program was started with, which others on the machine can read. */
const argumentsOf = (trial: TurnTrial): ReadonlyArray<string> =>
  trial.seen().split("\n").filter((line) => line.startsWith('{"args":')).flatMap((line) => decodeStart(line).args);

/** Every value a setting takes, each asked for the way a caller would. */
const valuesOf = (option: OptionDescriptor): ReadonlyArray<{ readonly value: string | boolean; readonly wanted: WantedSettings }> => {
  const byId = (value: string | boolean) => ({ value, wanted: { options: { [option.id]: value } } });
  if (option.type === "boolean") return [byId(true), byId(false)];
  return option.options.map(({ id }) => {
    const level = option.role === "reasoning" ? REASONING_LEVELS.find((name) => name === id || (name === "none" && id === "off")) : undefined;
    return level === undefined ? byId(id) : { value: id, wanted: { reasoning: level } };
  });
};

/** What a model takes, as text to compare. */
const takenBy = ({ options = [] }: ProviderModel): ReadonlySet<string> =>
  new Set(options.flatMap((option) => valuesOf(option).map(({ value }) => `${option.id}=${String(value)}`)));

/** What is particular to some providers. */
interface Particulars {
  /** How it names the models of another agent, when a name alone is not enough. */
  readonly modelPrefix?: string;
  /** False for one that is not told how many tokens a turn used. */
  readonly reportsUsage?: boolean;
  /** False for one whose agent is given no server of the turn's tools: its calls are made for it. */
  readonly connects?: boolean;
  /** False for a service that is asked over HTTP, with no program on this machine. */
  readonly hasProgram?: boolean;
}

/**
 * Check a provider against the contract every caller relies on. `sent` is what the program or
 * service sees of a setting. A stand-in that lists models lists two that take different ones.
 */
export const describeProvider = (
  provider: AgentProvider,
  standIn: MakeStandIn,
  sent: (id: string, value: string | boolean) => string,
  { modelPrefix = "", reportsUsage = true, connects = true, hasProgram = true }: Particulars = {},
): void => {
  const { info, capabilities } = provider;
  const attempt = (scene: Scene, changes?: RequestChanges) => tryTurn(provider, standIn, scene, changes);
  const failureIn = (scene: Scene, changes?: RequestChanges) => Effect.gen(function* () {
    const trial = yield* attempt(scene, changes);
    return { trial, failure: failureOf(yield* trial.run()) };
  });
  const goneBy = (trial: TurnTrial) => Effect.promise(() => vi.waitFor(() => expect(trial.isRunning()).toBe(false), { timeout: 500 }));

  describe(`${info.displayName} as a provider`, { timeout: 30_000 }, () => {
    it("refuses a key for another address, unless it says that it takes one", () => {
      const refusal = provider.missingSetup({ apiKey: OPERATOR_KEY, baseUrl: "https://gateway.test" });
      expect(refusal === undefined).toBe(info.takesBaseUrl === true);
    });

    it.live("answers a first turn, handing on what it says as it says it", () => Effect.gen(function* () {
      const trial = yield* attempt("answers");
      const ended = yield* trial.run();
      expect(ended).toMatchObject({ _tag: "Success", success: { text: ANSWER } });
      expect(trial.seen()).toContain("Say hello");
      const events = trial.outputs.flatMap((output) => output.events);
      expect(events.some(({ itemType }) => itemType === "message_delta")).toBe(true);
      expect(events.every(({ itemId }) => itemId !== "")).toBe(true);
      const { usage, nativeSessionId } = Result.getOrThrow(ended);
      if (reportsUsage) expect(usage?.usedTokens).toBeGreaterThan(0);
      if (capabilities.resume) expect(nativeSessionId).toMatch(/./);
      yield* goneBy(trial);
    }));

    it.live("carries a conversation on", () => Effect.gen(function* () {
      const conversation = capabilities.resume ? { nativeSessionId: ORIGINAL } : undefined;
      const history = [
        { role: "user" as const, content: "An earlier question" },
        { role: "assistant" as const, content: "An earlier answer" },
      ];
      const trial = yield* attempt("answers", { history, conversation });
      expect(yield* trial.run()).toMatchObject({ _tag: "Success", success: { text: ANSWER } });
      expect(trial.seen()).toContain(capabilities.resume ? ORIGINAL : "An earlier answer");
      expect(JSON.stringify(trial.outputs)).not.toContain("An earlier answer");
    }));

    it.live.runIf(capabilities.resume)("forks a conversation, or leaves the original alone when it cannot", () => Effect.gen(function* () {
      const trial = yield* attempt("answers", { conversation: { nativeSessionId: ORIGINAL, fork: true } });
      expect(yield* trial.run()).toMatchObject({ _tag: "Success" });
      expect(trial.seen().includes(ORIGINAL)).toBe(capabilities.fork);
    }));

    it.live("says what went wrong in a turn that failed", () => Effect.gen(function* () {
      const { failure } = yield* failureIn("fails");
      expect(["failed", "crashed"]).toContain(failure.reason);
      expect(`${failure.message}\n${failure.said ?? ""}`).toContain(SOMETHING_BROKE);
    }));

    it.live("tells a usage limit, which passes, from being signed out, which does not", () => Effect.gen(function* () {
      const [limited, signedOut] = yield* Effect.all([failureIn("is rate limited"), failureIn("is signed out")], { concurrency: "unbounded" });
      expect(limited.failure).toMatchObject({ reason: "rate_limited", retryable: true });
      expect(signedOut.failure).toMatchObject({ reason: "signed_out", retryable: false });
    }));

    it.live("answers as a language model of effect/ai, which tells a usage limit and a lost sign-in by their kind", () => Effect.gen(function* () {
      const asked = (scene: Scene) => Effect.gen(function* () {
        const { instance, workspacePath, seen } = yield* attempt(scene);
        const model = yield* languageModelOf(provider, { model: "auto", workspacePath, setup: instance.setup, host: instance.host });
        const ended = yield* Effect.result(Effect.provideService(LanguageModel.generateText({ prompt: "Say hello" }), LanguageModel.LanguageModel, model));
        return { ended, seen };
      });
      const [answered, limited, signedOut] = yield* Effect.all([asked("answers"), asked("is rate limited"), asked("is signed out")], { concurrency: "unbounded" });
      expect(Result.getOrThrow(answered.ended).text).toBe(ANSWER);
      expect(answered.seen()).toContain("Say hello");
      expect(limited.ended).toMatchObject({ _tag: "Failure", failure: { isRetryable: true, reason: { _tag: "RateLimitError" } } });
      expect(signedOut.ended).toMatchObject({ _tag: "Failure", failure: { isRetryable: false, reason: { _tag: "AuthenticationError" } } });
    }));

    it.live("finds the answer among output that makes no sense", () => Effect.gen(function* () {
      const trial = yield* attempt("answers among garbage");
      expect(yield* trial.run()).toMatchObject({ _tag: "Success", success: { text: ANSWER } });
    }));

    it.live("fails a turn that ends without an answer", () => Effect.gen(function* () {
      const { failure } = yield* failureIn("says nothing");
      expect(failure.reason).toBe("failed");
      expect(failure.message).not.toBe("");
    }));

    it.live("is gone, with all it started, once it is interrupted, stopped or out of time", () => Effect.gen(function* () {
      const end = (stop: (trial: TurnTrial, begun: Effect.Effect<void>) => Effect.Effect<TurnFailure["reason"] | undefined, TurnResult>) => Effect.gen(function* () {
        const trial = yield* attempt("hangs");
        const begun = Effect.promise(() => vi.waitFor(
          () => {
            expect(trial.isRunning()).toBe(true);
            expect(trial.outputs.some(({ events }) => events.length > 0)).toBe(true);
          },
          { timeout: 15_000 },
        ));
        const reason = yield* stop(trial, begun);
        yield* goneBy(trial);
        return reason;
      });
      const reasons = yield* Effect.all([
        end(({ turn }, begun) => Effect.gen(function* () {
          const running = yield* Effect.forkChild(turn, { startImmediately: true });
          yield* begun;
          yield* Fiber.interrupt(running);
          return undefined;
        })),
        end(({ turn }, begun) => Effect.gen(function* () {
          const stop = new AbortController();
          const ended = yield* Effect.forkChild(Effect.flip(boundedTurn(turn, { timeoutMs: 60_000, signal: stop.signal })), { startImmediately: true });
          yield* begun;
          stop.abort();
          return (yield* Fiber.join(ended)).reason;
        })),
        end(({ turn }) => Effect.map(Effect.flip(boundedTurn(turn, { timeoutMs: 2_000 })), ({ reason }) => reason)),
      ], { concurrency: "unbounded" });
      expect(reasons).toEqual([undefined, "interrupted", "timed_out"]);
    }));

    // @spec INV-DISPATCH-116
    it.live.skipIf(!hasProgram)("is stopped, and may be asked again, once its program has hung", () => Effect.gen(function* () {
      const trial = yield* attempt("hangs");
      const hung = yield* Effect.flip(trial.turn).pipe(Effect.provideService(HangLimit, { afterMs: 3_000 }));
      expect(hung).toMatchObject({ reason: "timed_out", retryable: true });
      expect(hung.message).toContain("was stopped because it had hung");
      yield* goneBy(trial);
    }));

    it.live("never starts for a caller that has already given up", () => Effect.gen(function* () {
      const trial = yield* attempt("answers");
      const ended = yield* Effect.flip(boundedTurn(trial.turn, { timeoutMs: 60_000, signal: AbortSignal.abort() }));
      expect(ended.reason).toBe("interrupted");
      expect(trial.seen()).toBe("");
    }));

    it.live("is never given the host's own secrets, and leaves the user's home as it was", () => Effect.gen(function* () {
      const trial = yield* attempt("answers", { env: Object.fromEntries(HOST_SECRETS.map((name) => [name, SECRET])) });
      writeFileSync(join(trial.home, "notes.md"), "mine");
      yield* trial.run();
      expect(trial.seen()).not.toBe("");
      expect(trial.seen()).not.toContain(SECRET);
      expect(filesIn(trial.home)).toEqual(["notes.md"]);
    }));

    it.live("uses the key the operator set, or says that it takes none", () => Effect.gen(function* () {
      const setup = { apiKey: OPERATOR_KEY };
      const trial = yield* attempt("answers", { setup });
      if (provider.missingSetup({ ...trial.setup, ...setup }) !== undefined) return;
      yield* trial.run();
      expect(trial.seen()).toContain(OPERATOR_KEY);
    }));

    const toolThat = (call: TurnTool["call"]): TurnTool => ({
      name: GIVEN_TOOL.name,
      description: "The price of a product",
      inputSchema: { type: "object", properties: { sku: { type: "string" } }, required: ["sku"] },
      call,
    });
    const costs = (price: string) => ({ text: `It costs ${price} euros`, isError: false });
    /** Nothing answers at the address of the turn's server any more, and no file has its token. */
    const isGone = (trial: TurnTrial) => Effect.gen(function* () {
      const server = trial.toolServer?.();
      expect(server !== undefined).toBe(connects);
      if (server === undefined) return;
      yield* Effect.promise(() => expect(fetch(server.url)).rejects.toThrow("fetch failed"));
      expect(readersOf(trial, server.token)).toEqual([]);
    });

    // @spec INV-WF-057
    it.live("lends the agent the turn's tools, for as long as the turn lasts, and shows its calls", () => Effect.gen(function* () {
      const given: Array<string> = [];
      const tokenOf = (turn: TurnTrial) => turn.toolServer?.()?.token;
      /** Who may read the files that hold the token while the agent works: they go when the turn ends. */
      let readers: ReadonlyArray<string> = [];
      const tool = toolThat((input) =>
        Effect.sync(() => {
          given.push(JSON.stringify(input));
          const token = tokenOf(trial);
          if (token !== undefined) readers = readersOf(trial, token);
          return costs("12");
        }),
      );
      const trial = yield* attempt("uses a tool", { tools: [tool] });
      expect(yield* trial.run()).toMatchObject({ _tag: "Success", success: { text: "It costs 12 euros" } });
      expect(given).toEqual([JSON.stringify(GIVEN_TOOL.input)]);
      const shown = trial.outputs.flatMap((output) => output.events).filter(({ itemType, title }) => itemType === "mcp_tool_call" && title.includes(tool.name));
      expect(shown[0]?.status).toBe("inProgress");
      // What the transcript has of it in the end: what was asked, what came of it, and that it is over.
      const kept = shown.reduce((before, event) => ({ ...before, ...event }));
      expect(kept).toMatchObject({ status: "completed", detailText: "It costs 12 euros" });
      expect(kept.payloadJson).toContain(`"input":${JSON.stringify(GIVEN_TOOL.input)}`);
      // Its token is for its agent alone: others on the machine can read a program's arguments, and the transcript is kept.
      const token = tokenOf(trial) ?? "no server";
      expect(argumentsOf(trial).filter((argument) => argument.includes(token))).toEqual([]);
      expect(JSON.stringify(trial.outputs)).not.toContain(token);
      expect(readers.filter((mode) => mode !== "600")).toEqual([]);
      yield* goneBy(trial);
      yield* isGone(trial);
    }));

    // @spec INV-WF-057
    it.live("keeps the tools of turns that run at the same time apart, and from a turn that has none", () => Effect.gen(function* () {
      const machine = temporaryFolder();
      const bare = yield* attempt("answers", { machine, turnId: "turn_bare" });
      const bothCall = Latch.makeUnsafe();
      const bareEnded = Latch.makeUnsafe();
      let calls = 0;
      /** Answers when both calls are under way and the turn without tools has come and gone. */
      const sells = (price: string) =>
        toolThat(() =>
          Effect.gen(function* () {
            calls += 1;
            if (calls === 2) yield* bothCall.open;
            yield* bareEnded.await;
            return costs(price);
          }),
        );
      const sale = (price: string) => Effect.gen(function* () {
        const trial = yield* attempt("uses a tool", { machine, turnId: `turn_${price}`, tools: [sells(price)] });
        expect(yield* trial.run()).toMatchObject({ _tag: "Success", success: { text: costs(price).text } });
        yield* isGone(trial);
      });
      const without = bothCall.await.pipe(Effect.andThen(bare.turn), Effect.result, Effect.ensuring(bareEnded.open));
      const [ended] = yield* Effect.all([without, sale("12"), sale("15")], { concurrency: "unbounded" });
      expect(ended).toMatchObject({ _tag: "Success", success: { text: ANSWER } });
      expect(bare.toolServer?.()).toBeUndefined();
    }));

    it.live.runIf(capabilities.resume)("gives a conversation that goes on the tools of its new turn", () => Effect.gen(function* () {
      const trial = yield* attempt("uses a tool", { conversation: { nativeSessionId: ORIGINAL }, tools: [toolThat(() => Effect.succeed(costs("12")))] });
      expect(yield* trial.run()).toMatchObject({ _tag: "Success", success: { text: "It costs 12 euros" } });
      expect(trial.seen()).toContain(ORIGINAL);
    }));

    it.live("stops a call under way when the turn is stopped", () => Effect.gen(function* () {
      let calls = 0;
      let stopped = 0;
      const tool = toolThat(() => Effect.andThen(Effect.sync(() => void (calls += 1)), Effect.onInterrupt(Effect.never, () => Effect.sync(() => void (stopped += 1)))));
      const trial = yield* attempt("uses a tool", { tools: [tool] });
      const running = yield* Effect.forkChild(trial.turn, { startImmediately: true });
      yield* Effect.promise(() => vi.waitFor(() => expect(calls).toBe(1), { timeout: 15_000 }));
      yield* Fiber.interrupt(running);
      expect(stopped).toBe(1);
      yield* goneBy(trial);
      yield* isGone(trial);
    }));

    // @spec INV-WF-056
    it.live("fails a turn whose agent never saw its tools, and no other", () => Effect.gen(function* () {
      const trial = yield* attempt("answers", { tools: [toolThat(() => Effect.die("never called"))] });
      const ended = yield* trial.run();
      // It was told of them with its prompt.
      if (!connects) return expect(ended).toMatchObject({ _tag: "Success", success: { text: ANSWER } });
      const failure = failureOf(ended);
      expect(failure).toMatchObject({ reason: "failed", retryable: true });
      expect(failure.message).toContain("without connecting to its tools");
      yield* isGone(trial);
    }));

    it.live.runIf(provider.signIn !== undefined)("reports a program that is not there as a failure no retry will mend", () => Effect.gen(function* () {
      const missing = join(tmpdir(), "factorify-no-such-agent");
      expect(existsSync(missing)).toBe(false);
      const { failure } = yield* failureIn("answers", { setup: { binaryPath: missing } });
      expect(failure).toMatchObject({ reason: "crashed", retryable: false });
    }));

    const listed = () => Effect.gen(function* () {
      const trial = yield* attempt("answers");
      return { trial, models: yield* provider.models(trial.instance) };
    });
    const NEW_MODEL = "a-model-from-tomorrow";
    const UNLISTED = `${modelPrefix}${NEW_MODEL}`;
    /** Its models, or one that it does not know where its fallback applies. */
    const choosable = () => Effect.gen(function* () {
      const { models } = yield* listed();
      return models.length > 0 ? models : [{ id: UNLISTED, label: UNLISTED, options: provider.fallbackOptions ?? [] }];
    });
    const isRefused = (model: string, wanted: WantedSettings) => Effect.gen(function* () {
      const { trial, failure } = yield* failureIn("answers", { model, ...wanted });
      expect(failure, JSON.stringify({ model, wanted })).toMatchObject({ reason: "unsupported", retryable: false });
      expect(trial.seen()).not.toContain("Say hello");
      return failure.message;
    });

    it.live("lists its models once, without a turn, and without a setting that lets it act unasked", () => Effect.gen(function* () {
      const { trial, models } = yield* listed();
      expect(new Set(models.map(({ id }) => id)).size).toBe(models.length);
      expect(trial.seen()).not.toContain("Say hello");
      const before = trial.starts();
      expect(before).toBe(models.length > 0 ? 1 : 0);
      expect(yield* provider.models(trial.instance)).toEqual(models);
      expect(trial.starts()).toBe(before);
      const offered = [...models.flatMap(({ options = [] }) => options), ...(provider.fallbackOptions ?? [])];
      expect(offered.filter(({ id }) => FORBIDDEN_SETTINGS.some((setting) => setting.id === id))).toEqual([]);
      yield* goneBy(trial);
    }));

    it.live.runIf(provider.limits !== undefined)("has no limits when a key pays, which it knows without starting its program", () => Effect.gen(function* () {
      const trial = yield* attempt("answers", { setup: { apiKey: OPERATOR_KEY } });
      expect(yield* limitsOf(provider, trial)).toEqual(Result.succeed([]));
      expect(trial.starts()).toBe(0);
    }));

    it.live("hands its program each setting that a model takes", () => Effect.gen(function* () {
      const models = yield* choosable();
      const wanted = models.flatMap(({ id: model, options = [] }) => options.flatMap((option) => valuesOf(option).map((each) => ({ model, id: option.id, ...each }))));
      expect(wanted).not.toEqual([]);
      yield* Effect.forEach(wanted, ({ model, id, value, wanted: settings }) => Effect.gen(function* () {
        const trial = yield* attempt("answers", { model, ...settings });
        expect(yield* trial.run(), `${model}: ${id}`).toMatchObject({ _tag: "Success" });
        expect(trial.seen()).toContain(sent(id, value));
      }), { concurrency: "unbounded" });
    }));

    it.live("keeps the settings of one model from another", () => Effect.gen(function* () {
      const models = yield* choosable();
      if (models[0]?.id === UNLISTED) return;
      const refusals = models.flatMap((from) =>
        models.flatMap((to) => {
          const takes = takenBy(to);
          return (from.options ?? []).flatMap((option) =>
            valuesOf(option)
              .filter(({ value }) => !takes.has(`${option.id}=${String(value)}`))
              .map(({ wanted }) => ({ from, to, wanted })),
          );
        }),
      );
      expect(refusals.some(({ from, to }) => refusals.some((back) => back.from === to && back.to === from))).toBe(true);
      yield* Effect.forEach(refusals, ({ to, wanted }) => isRefused(to.id, wanted), { concurrency: "unbounded" });
    }));

    it.live("refuses what no model takes before it sends the prompt, and says what may be had", () => Effect.gen(function* () {
      const [model] = yield* choosable();
      const [option] = model?.options ?? [];
      if (model === undefined || option === undefined) return expect.unreachable("the first model should have settings");
      const holes = ["permission-mode", "args", "env", "model", "sandbox_mode", ...FORBIDDEN_SETTINGS.map(({ id }) => id)];
      const messages = yield* Effect.forEach(holes, (id) => isRefused(model.id, { options: { [id]: "full" } }), { concurrency: "unbounded" });
      expect(messages.every((message) => message.includes(option.id))).toBe(true);
      const accepted = option.type === "select" ? (option.options[0]?.id ?? "") : "true";
      expect(yield* isRefused(model.id, { options: { [option.id]: `${accepted} --yolo` } })).toContain(accepted);
      yield* isRefused(model.id, { options: { [option.id]: option.type === "select" ? true : "true" } });
    }));

    it.live("runs a model it does not list, asking nothing, and gives it only settings that any model takes", () => Effect.gen(function* () {
      const trial = yield* attempt("answers", { model: UNLISTED });
      expect(yield* trial.run()).toMatchObject({ _tag: "Success" });
      expect(trial.seen()).toContain(NEW_MODEL);
      expect(trial.starts()).toBe(1);
      yield* isRefused(UNLISTED, { options: { "a-setting-from-tomorrow": true } });
      const general = provider.fallbackOptions?.[0];
      if (general === undefined) yield* isRefused(UNLISTED, { reasoning: "high" });
      else {
        const withLevel = yield* attempt("answers", { model: UNLISTED, reasoning: "high" });
        expect(yield* withLevel.run()).toMatchObject({ _tag: "Success" });
        expect(withLevel.seen()).toContain(sent(general.id, "high"));
      }
    }));

    it.live("knows whether its program is there without starting it", () => Effect.gen(function* () {
      const trial = yield* attempt("answers");
      const isPresent = (binaryPath: string | undefined) =>
        provider.isPresent({ ...trial.instance, setup: { ...trial.instance.setup, binaryPath }, host: { ...trial.instance.host, env: { PATH: trial.home } } });
      expect(yield* isPresent(trial.setup.binaryPath)).toBe(true);
      expect(yield* isPresent(undefined)).toBe(provider.signIn === undefined);
      expect(trial.starts()).toBe(0);
    }));

    it.live("is ready to run with its stand-in's setup", () => Effect.gen(function* () {
      const { setup } = yield* attempt("answers");
      expect(provider.missingSetup(setup)).toBeUndefined();
    }));
  });
};
