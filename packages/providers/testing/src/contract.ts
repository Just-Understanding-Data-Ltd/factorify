import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentProvider,
  boundedTurn,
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
import { Effect, Fiber, Latch, Result, Schema } from "effect";
import { describe, expect, it, onTestFinished, vi } from "vitest";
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

export type MakeStandIn = (scene: Scene, dir: string) => StandIn | Promise<StandIn>;

export interface TurnTrial extends StandIn {
  /** The user's home, which a turn must leave as it was. */
  readonly home: string;
  readonly workspacePath: string;
  readonly outputs: ReadonlyArray<TurnOutput>;
  readonly instance: ProviderInstance;
  /** Run the turn to its end. */
  readonly run: () => Promise<Result.Result<TurnResult, TurnFailure>>;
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
export const tryTurn = async (provider: AgentProvider, standIn: MakeStandIn, scene: Scene, changes: RequestChanges = {}): Promise<TurnTrial> => {
  const agent = await standIn(scene, temporaryFolder());
  const outputs: Array<TurnOutput> = [];
  const request = turnRequest({
    onOutput: (output) => outputs.push(output),
    ...changes,
    env: { PATH: process.env["PATH"] ?? "", ...changes.env },
    setup: { ...agent.setup, ...changes.setup },
  });
  agent.prepare?.(request);
  const turn = provider.runTurn(request);
  return { ...agent, instance: request, home: request.host.home, workspacePath: request.workspacePath, outputs, turn, run: () => Effect.runPromise(Effect.result(turn)) };
};

/** What a provider that can tell its limits says of them. */
export const limitsOf = (provider: AgentProvider, { instance }: TurnTrial): Promise<Result.Result<ReadonlyArray<ProviderLimit>, TurnFailure>> =>
  Effect.runPromise(Effect.result(provider.limits?.(instance) ?? Effect.die(`${provider.info.displayName} cannot tell its limits`)));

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
}

/**
 * Check a provider against the contract every caller relies on. `sent` is what the program or
 * service sees of a setting. A stand-in that lists models lists two that take different ones.
 */
export const describeProvider = (
  provider: AgentProvider,
  standIn: MakeStandIn,
  sent: (id: string, value: string | boolean) => string,
  { modelPrefix = "", reportsUsage = true, connects = true }: Particulars = {},
): void => {
  const { info, capabilities } = provider;
  const attempt = (scene: Scene, changes?: RequestChanges) => tryTurn(provider, standIn, scene, changes);
  const failureIn = async (scene: Scene, changes?: RequestChanges) => {
    const trial = await attempt(scene, changes);
    return { trial, failure: failureOf(await trial.run()) };
  };
  const goneBy = async (trial: TurnTrial) => vi.waitFor(() => expect(trial.isRunning()).toBe(false), { timeout: 500 });

  describe(`${info.displayName} as a provider`, { timeout: 30_000 }, () => {
    it("refuses a key for another address, unless it says that it takes one", () => {
      const refusal = provider.missingSetup({ apiKey: OPERATOR_KEY, baseUrl: "https://gateway.test" });
      expect(refusal === undefined).toBe(info.takesBaseUrl === true);
    });

    it("answers a first turn, handing on what it says as it says it", async () => {
      const trial = await attempt("answers");
      const ended = await trial.run();
      expect(ended).toMatchObject({ _tag: "Success", success: { text: ANSWER } });
      expect(trial.seen()).toContain("Say hello");
      const events = trial.outputs.flatMap((output) => output.events);
      expect(events.some(({ itemType }) => itemType === "message_delta")).toBe(true);
      expect(events.every(({ itemId }) => itemId !== "")).toBe(true);
      const { usage, nativeSessionId } = Result.getOrThrow(ended);
      if (reportsUsage) expect(usage?.usedTokens).toBeGreaterThan(0);
      if (capabilities.resume) expect(nativeSessionId).toMatch(/./);
      await goneBy(trial);
    });

    it("carries a conversation on", async () => {
      const conversation = capabilities.resume ? { nativeSessionId: ORIGINAL } : undefined;
      const history = [
        { role: "user" as const, content: "An earlier question" },
        { role: "assistant" as const, content: "An earlier answer" },
      ];
      const trial = await attempt("answers", { history, conversation });
      expect(await trial.run()).toMatchObject({ _tag: "Success", success: { text: ANSWER } });
      expect(trial.seen()).toContain(capabilities.resume ? ORIGINAL : "An earlier answer");
      expect(JSON.stringify(trial.outputs)).not.toContain("An earlier answer");
    });

    it.runIf(capabilities.resume)("forks a conversation, or leaves the original alone when it cannot", async () => {
      const trial = await attempt("answers", { conversation: { nativeSessionId: ORIGINAL, fork: true } });
      expect(await trial.run()).toMatchObject({ _tag: "Success" });
      expect(trial.seen().includes(ORIGINAL)).toBe(capabilities.fork);
    });

    it("says what went wrong in a turn that failed", async () => {
      const { failure } = await failureIn("fails");
      expect(["failed", "crashed"]).toContain(failure.reason);
      expect(`${failure.message}\n${failure.said ?? ""}`).toContain(SOMETHING_BROKE);
    });

    it("tells a usage limit, which passes, from being signed out, which does not", async () => {
      const [limited, signedOut] = await Promise.all([failureIn("is rate limited"), failureIn("is signed out")]);
      expect(limited.failure).toMatchObject({ reason: "rate_limited", retryable: true });
      expect(signedOut.failure).toMatchObject({ reason: "signed_out", retryable: false });
    });

    it("finds the answer among output that makes no sense", async () => {
      const trial = await attempt("answers among garbage");
      expect(await trial.run()).toMatchObject({ _tag: "Success", success: { text: ANSWER } });
    });

    it("fails a turn that ends without an answer", async () => {
      const { failure } = await failureIn("says nothing");
      expect(failure.reason).toBe("failed");
      expect(failure.message).not.toBe("");
    });

    it("is gone, with all it started, once it is interrupted, stopped or out of time", async () => {
      const end = async (stop: (trial: TurnTrial, begun: () => Promise<void>) => Promise<TurnFailure["reason"] | undefined>) => {
        const trial = await attempt("hangs");
        const begun = () => vi.waitFor(
          () => {
            expect(trial.isRunning()).toBe(true);
            expect(trial.outputs.some(({ events }) => events.length > 0)).toBe(true);
          },
          { timeout: 15_000 },
        );
        const reason = await stop(trial, begun);
        await goneBy(trial);
        return reason;
      };
      const reasons = await Promise.all([
        end(async ({ turn }, begun) => {
          const running = Effect.runFork(turn);
          await begun();
          await Effect.runPromise(Fiber.interrupt(running));
          return undefined;
        }),
        end(async ({ turn }, begun) => {
          const stop = new AbortController();
          const ended = Effect.runPromise(Effect.flip(boundedTurn(turn, { timeoutMs: 60_000, signal: stop.signal })));
          await begun();
          stop.abort();
          return (await ended).reason;
        }),
        end(async ({ turn }) => (await Effect.runPromise(Effect.flip(boundedTurn(turn, { timeoutMs: 2_000 })))).reason),
      ]);
      expect(reasons).toEqual([undefined, "interrupted", "timed_out"]);
    });

    it("never starts for a caller that has already given up", async () => {
      const trial = await attempt("answers");
      const ended = await Effect.runPromise(Effect.flip(boundedTurn(trial.turn, { timeoutMs: 60_000, signal: AbortSignal.abort() })));
      expect(ended.reason).toBe("interrupted");
      expect(trial.seen()).toBe("");
    });

    it("is never given the host's own secrets, and leaves the user's home as it was", async () => {
      const trial = await attempt("answers", { env: Object.fromEntries(HOST_SECRETS.map((name) => [name, SECRET])) });
      writeFileSync(join(trial.home, "notes.md"), "mine");
      await trial.run();
      expect(trial.seen()).not.toBe("");
      expect(trial.seen()).not.toContain(SECRET);
      expect(filesIn(trial.home)).toEqual(["notes.md"]);
    });

    it("uses the key the operator set, or says that it takes none", async () => {
      const setup = { apiKey: OPERATOR_KEY };
      const trial = await attempt("answers", { setup });
      if (provider.missingSetup({ ...trial.setup, ...setup }) !== undefined) return;
      await trial.run();
      expect(trial.seen()).toContain(OPERATOR_KEY);
    });

    const toolThat = (call: TurnTool["call"]): TurnTool => ({
      name: GIVEN_TOOL.name,
      description: "The price of a product",
      inputSchema: { type: "object", properties: { sku: { type: "string" } }, required: ["sku"] },
      call,
    });
    const costs = (price: string) => ({ text: `It costs ${price} euros`, isError: false });
    /** Nothing answers at the address of the turn's server any more, and no file has its token. */
    const isGone = async (trial: TurnTrial) => {
      const server = trial.toolServer?.();
      expect(server !== undefined).toBe(connects);
      if (server === undefined) return;
      await expect(fetch(server.url)).rejects.toThrow("fetch failed");
      expect(readersOf(trial, server.token)).toEqual([]);
    };

    // @spec INV-WF-057
    it.runIf(capabilities.tools)("lends the agent the turn's tools, for as long as the turn lasts, and shows its calls", async () => {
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
      const trial = await attempt("uses a tool", { tools: [tool] });
      expect(await trial.run()).toMatchObject({ _tag: "Success", success: { text: "It costs 12 euros" } });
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
      await goneBy(trial);
      await isGone(trial);
    });

    // @spec INV-WF-057
    it.runIf(capabilities.tools)("keeps the tools of turns that run at the same time apart, and from a turn that has none", async () => {
      const machine = temporaryFolder();
      const bare = await attempt("answers", { machine, turnId: "turn_bare" });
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
      const sale = async (price: string) => {
        const trial = await attempt("uses a tool", { machine, turnId: `turn_${price}`, tools: [sells(price)] });
        expect(await trial.run()).toMatchObject({ _tag: "Success", success: { text: costs(price).text } });
        await isGone(trial);
      };
      const without = bothCall.await.pipe(Effect.andThen(bare.turn), Effect.result, Effect.ensuring(bareEnded.open));
      const [ended] = await Promise.all([Effect.runPromise(without), sale("12"), sale("15")]);
      expect(ended).toMatchObject({ _tag: "Success", success: { text: ANSWER } });
      expect(bare.toolServer?.()).toBeUndefined();
    });

    it.runIf(capabilities.tools && capabilities.resume)("gives a conversation that goes on the tools of its new turn", async () => {
      const trial = await attempt("uses a tool", { conversation: { nativeSessionId: ORIGINAL }, tools: [toolThat(() => Effect.succeed(costs("12")))] });
      expect(await trial.run()).toMatchObject({ _tag: "Success", success: { text: "It costs 12 euros" } });
      expect(trial.seen()).toContain(ORIGINAL);
    });

    it.runIf(capabilities.tools)("stops a call under way when the turn is stopped", async () => {
      let calls = 0;
      let stopped = 0;
      const tool = toolThat(() => Effect.andThen(Effect.sync(() => void (calls += 1)), Effect.onInterrupt(Effect.never, () => Effect.sync(() => void (stopped += 1)))));
      const trial = await attempt("uses a tool", { tools: [tool] });
      const running = Effect.runFork(trial.turn);
      await vi.waitFor(() => expect(calls).toBe(1), { timeout: 15_000 });
      await Effect.runPromise(Fiber.interrupt(running));
      expect(stopped).toBe(1);
      await goneBy(trial);
      await isGone(trial);
    });

    // @spec INV-WF-056
    it.runIf(capabilities.tools)("fails a turn whose agent never saw its tools, and no other", async () => {
      const trial = await attempt("answers", { tools: [toolThat(() => Effect.die("never called"))] });
      const ended = await trial.run();
      // It was told of them with its prompt.
      if (!connects) return expect(ended).toMatchObject({ _tag: "Success", success: { text: ANSWER } });
      const failure = failureOf(ended);
      expect(failure).toMatchObject({ reason: "failed", retryable: true });
      expect(failure.message).toContain("without connecting to its tools");
      return isGone(trial);
    });

    // @spec INV-WF-056
    it.runIf(!capabilities.tools)("refuses a turn with tools, which it cannot give its agent", async () => {
      const { trial, failure } = await failureIn("answers", { tools: [toolThat(() => Effect.die("never called"))] });
      expect(failure).toMatchObject({ reason: "unsupported", retryable: false });
      expect(failure.message).toContain(info.displayName);
      expect(failure.message).toContain(GIVEN_TOOL.name);
      expect(trial.seen()).toBe("");
    });

    it.runIf(provider.signIn !== undefined)("reports a program that is not there as a failure no retry will mend", async () => {
      const missing = join(tmpdir(), "factorify-no-such-agent");
      expect(existsSync(missing)).toBe(false);
      const { failure } = await failureIn("answers", { setup: { binaryPath: missing } });
      expect(failure).toMatchObject({ reason: "crashed", retryable: false });
    });

    const listed = async () => {
      const trial = await attempt("answers");
      return { trial, models: await Effect.runPromise(provider.models(trial.instance)) };
    };
    const NEW_MODEL = "a-model-from-tomorrow";
    const UNLISTED = `${modelPrefix}${NEW_MODEL}`;
    /** Its models, or one that it does not know where its fallback applies. */
    const choosable = async (): Promise<ReadonlyArray<ProviderModel>> => {
      const { models } = await listed();
      return models.length > 0 ? models : [{ id: UNLISTED, label: UNLISTED, options: provider.fallbackOptions ?? [] }];
    };
    const isRefused = async (model: string, wanted: WantedSettings) => {
      const { trial, failure } = await failureIn("answers", { model, ...wanted });
      expect(failure, JSON.stringify({ model, wanted })).toMatchObject({ reason: "unsupported", retryable: false });
      expect(trial.seen()).not.toContain("Say hello");
      return failure.message;
    };

    it("lists its models once, without a turn, and without a setting that lets it act unasked", async () => {
      const { trial, models } = await listed();
      expect(new Set(models.map(({ id }) => id)).size).toBe(models.length);
      expect(trial.seen()).not.toContain("Say hello");
      const before = trial.starts();
      expect(before).toBe(models.length > 0 ? 1 : 0);
      expect(await Effect.runPromise(provider.models(trial.instance))).toEqual(models);
      expect(trial.starts()).toBe(before);
      const offered = [...models.flatMap(({ options = [] }) => options), ...(provider.fallbackOptions ?? [])];
      expect(offered.filter(({ id }) => FORBIDDEN_SETTINGS.some((setting) => setting.id === id))).toEqual([]);
      await goneBy(trial);
    });

    it.runIf(provider.limits !== undefined)("has no limits when a key pays, which it knows without starting its program", async () => {
      const trial = await attempt("answers", { setup: { apiKey: OPERATOR_KEY } });
      expect(await limitsOf(provider, trial)).toEqual(Result.succeed([]));
      expect(trial.starts()).toBe(0);
    });

    it("hands its program each setting that a model takes", async () => {
      const models = await choosable();
      const wanted = models.flatMap(({ id: model, options = [] }) => options.flatMap((option) => valuesOf(option).map((each) => ({ model, id: option.id, ...each }))));
      expect(wanted).not.toEqual([]);
      await Promise.all(
        wanted.map(async ({ model, id, value, wanted: settings }) => {
          const trial = await attempt("answers", { model, ...settings });
          expect(await trial.run(), `${model}: ${id}`).toMatchObject({ _tag: "Success" });
          expect(trial.seen()).toContain(sent(id, value));
        }),
      );
    });

    it("keeps the settings of one model from another", async () => {
      const models = await choosable();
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
      await Promise.all(refusals.map(({ to, wanted }) => isRefused(to.id, wanted)));
    });

    it("refuses what no model takes before it sends the prompt, and says what may be had", async () => {
      const [model] = await choosable();
      const [option] = model?.options ?? [];
      if (model === undefined || option === undefined) return expect.unreachable("the first model should have settings");
      const holes = ["permission-mode", "args", "env", "model", "sandbox_mode", ...FORBIDDEN_SETTINGS.map(({ id }) => id)];
      const messages = await Promise.all(holes.map((id) => isRefused(model.id, { options: { [id]: "full" } })));
      expect(messages.every((message) => message.includes(option.id))).toBe(true);
      const accepted = option.type === "select" ? (option.options[0]?.id ?? "") : "true";
      expect(await isRefused(model.id, { options: { [option.id]: `${accepted} --yolo` } })).toContain(accepted);
      await isRefused(model.id, { options: { [option.id]: option.type === "select" ? true : "true" } });
    });

    it("runs a model it does not list, asking nothing, and gives it only settings that any model takes", async () => {
      const trial = await attempt("answers", { model: UNLISTED });
      expect(await trial.run()).toMatchObject({ _tag: "Success" });
      expect(trial.seen()).toContain(NEW_MODEL);
      expect(trial.starts()).toBe(1);
      await isRefused(UNLISTED, { options: { "a-setting-from-tomorrow": true } });
      const general = provider.fallbackOptions?.[0];
      if (general === undefined) await isRefused(UNLISTED, { reasoning: "high" });
      else {
        const withLevel = await attempt("answers", { model: UNLISTED, reasoning: "high" });
        expect(await withLevel.run()).toMatchObject({ _tag: "Success" });
        expect(withLevel.seen()).toContain(sent(general.id, "high"));
      }
    });

    it("knows whether its program is there without starting it", async () => {
      const trial = await attempt("answers");
      const isPresent = (binaryPath: string | undefined) =>
        Effect.runPromise(provider.isPresent({ ...trial.instance, setup: { ...trial.instance.setup, binaryPath }, host: { ...trial.instance.host, env: { PATH: trial.home } } }));
      expect(await isPresent(trial.setup.binaryPath)).toBe(true);
      expect(await isPresent(undefined)).toBe(provider.signIn === undefined);
      expect(trial.starts()).toBe(0);
    });

    it("is ready to run with its stand-in's setup", async () => {
      const { setup } = await attempt("answers");
      expect(provider.missingSetup(setup)).toBeUndefined();
    });
  });
};
