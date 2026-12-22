/** Opening a conversation with an agent and choosing its settings: everything before the prompt. */
import { chosenModel, type TurnFailure, turnFailure, type TurnLog, reasonOf, type TurnSettings } from "@tx-agent-kit/provider-core";
import { Effect, Option, type Schema } from "effect";
import type { AcpAgent } from "./index";
import { type AgentRefusal, type Connection, errorText } from "./connection";
import { choicesOf, modelOption } from "./settings";
import { AUTH_REQUIRED, type ConfigOption, configOptionsOf, decodeCreated, decodeInitialized, decodeOpened, type OpenedSession, PROTOCOL_VERSION } from "./wire";

const SIGN_IN_TIMEOUT = "15 seconds";

export interface Session {
  readonly id: string;
  readonly options: ReadonlyArray<ConfigOption>;
  readonly modes: OpenedSession["modes"];
}

const failureFrom =
  ({ info }: AcpAgent, log: TurnLog) =>
  (cause: AgentRefusal | TurnFailure): TurnFailure => {
    if (cause._tag === "TurnFailure") return cause;
    const message = errorText(cause.error);
    if (cause.error.code === AUTH_REQUIRED) return turnFailure("signed_out", `${info.displayName} is not signed in: ${message}`, log.facts());
    return turnFailure(reasonOf(message) ?? "failed", `${info.displayName} refused ${cause.method}: ${message}`, log.facts());
  };

export const sessionsOf = (agent: AcpAgent, link: Connection, log: TurnLog) => {
  const { displayName } = agent.info;
  const refused = failureFrom(agent, log);
  const ask = (method: string, params: Schema.JsonObject) => link.request(method, params).pipe(Effect.mapError(refused));
  const strange = (method: string) => turnFailure("failed", `${displayName} gave an answer to ${method} that the protocol does not have`);

  /** Try to open a conversation, naming the sign-in method if the agent wants that first. */
  const open = (method: string, params: Schema.JsonObject): Effect.Effect<Schema.Json, TurnFailure> =>
    link.request(method, params).pipe(
      Effect.catchTag("AgentRefusal", (refusal) => {
        if (refusal.error.code !== AUTH_REQUIRED || agent.authMethodId === undefined) return Effect.fail(refusal);
        return link.request("authenticate", { methodId: agent.authMethodId }).pipe(
          // Signed out, it may wait for somebody to sign in, and nobody will.
          Effect.timeoutOrElse({ duration: SIGN_IN_TIMEOUT, orElse: () => Effect.fail(refusal) }),
          Effect.catchTag("AgentRefusal", () => Effect.fail(refusal)),
          Effect.andThen(link.request(method, params)),
        );
      }),
      Effect.mapError(refused),
    );

  /** Say who we are, and learn what the agent can do. */
  const greet = Effect.gen(function* () {
    const initialized = decodeInitialized(
      yield* ask("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        // It works with its own tools, in its own sandbox: ours are not offered.
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "factorify", version: "1" },
      }),
    );
    if (Option.isNone(initialized)) return yield* strange("initialize");
    const { protocolVersion, agentCapabilities } = initialized.value;
    if (protocolVersion !== PROTOCOL_VERSION) {
      return yield* turnFailure("failed", `${displayName} speaks version ${protocolVersion} of the Agent Client Protocol, not ${PROTOCOL_VERSION}`);
    }
    return agentCapabilities ?? {};
  });

  const start = (cwd: string): Effect.Effect<Session, TurnFailure> =>
    Effect.gen(function* () {
      const created = decodeCreated(yield* open("session/new", { cwd, mcpServers: [] }));
      if (Option.isNone(created)) return yield* strange("session/new");
      return { id: created.value.sessionId, options: configOptionsOf(created.value), modes: created.value.modes };
    });

  const reopen = (method: "session/resume" | "session/load", id: string, cwd: string): Effect.Effect<Session, TurnFailure> =>
    Effect.gen(function* () {
      const opened = Option.getOrElse(decodeOpened(yield* open(method, { cwd, mcpServers: [], sessionId: id })), (): OpenedSession => ({}));
      return { id, options: configOptionsOf(opened), modes: opened.modes };
    });

  const holds = ({ options }: Session, id: string, value: string | boolean) => options.find((option) => option.id === id)?.currentValue === value;

  /** The session with a setting changed. Changing one may change which others there are. */
  const choose = (session: Session, id: string, value: string | boolean): Effect.Effect<Session, TurnFailure> =>
    ask("session/set_config_option", { sessionId: session.id, configId: id, value, ...(typeof value === "boolean" ? { type: "boolean" } : {}) }).pipe(
      Effect.map((answer) => {
        const now = configOptionsOf(Option.getOrElse(decodeOpened(answer), (): OpenedSession => ({})));
        if (now.length > 0) return { ...session, options: now };
        // An answer without the settings: it did as asked. Those of the model before say nothing about a new one.
        const isModel = modelOption(session.options)?.id === id;
        const options = session.options.filter((option) => !isModel || option.id === id || agent.safeguards.some((safeguard) => safeguard.id === option.id));
        return { ...session, options: options.map((option) => (option.id === id ? { ...option, currentValue: value } : option)) };
      }),
    );

  const notKept = (id: string, value: string | boolean) => turnFailure("unsupported", `${displayName} did not keep "${id}" at ${JSON.stringify(value)}`);

  const chooseModel = (session: Session, requested: string): Effect.Effect<Session, TurnFailure> =>
    Effect.gen(function* () {
      const model = chosenModel(requested, new RegExp(`^${agent.info.id}:`));
      if (model === undefined) return session;
      const option = modelOption(session.options);
      if (option === undefined) return yield* turnFailure("failed", `${displayName} does not let its model be chosen, so it cannot use "${model}"`);
      const chosen = yield* choose(session, option.id, model);
      // A name it does not list may be a short one, which it answers with the full name.
      const listed = choicesOf(option).some(({ value }) => value === model);
      if (listed && !holds(chosen, option.id, model)) return yield* notKept(option.id, model);
      return chosen;
    });

  const applySettings = (session: Session, settings: TurnSettings): Effect.Effect<Session, TurnFailure> =>
    Effect.gen(function* () {
      let current = session;
      for (const [id, value] of Object.entries(settings)) current = yield* choose(current, id, value);
      const changed = Object.entries(settings).find(([id, value]) => !holds(current, id, value));
      if (changed) return yield* notKept(...changed);
      return current;
    });

  /** Last of all, so that no other setting can undo it. */
  const applySafeguards = (session: Session): Effect.Effect<void, TurnFailure> =>
    Effect.gen(function* () {
      let current = session;
      const missing = ({ id, value }: AcpAgent["safeguards"][number]) =>
        turnFailure("failed", `${displayName} no longer offers "${id}: ${value}", which keeps it from acting unasked`);
      for (const safeguard of agent.safeguards) {
        const { id, value } = safeguard;
        if (current.options.some((option) => option.id === id)) current = yield* choose(current, id, value);
        else if (id === "mode" && current.modes?.availableModes.some((mode) => mode.id === value)) {
          yield* ask("session/set_mode", { sessionId: current.id, modeId: value });
        } else return yield* missing(safeguard);
      }
      const undone = agent.safeguards.find(({ id, value }) => current.options.some((option) => option.id === id) && !holds(current, id, value));
      if (undone) return yield* missing(undone);
    });

  return { ask, strange, greet, start, reopen, choose, chooseModel, applySettings, applySafeguards };
};
