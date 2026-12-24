/** Opening a conversation with an agent and choosing its settings: everything before the prompt. */
import type { AgentRequestMethod, AgentRequestParamsByMethod, InitializeRequest, NewSessionRequest } from "@agentclientprotocol/sdk";
import { chosenModel, type TurnFailure, turnFailure, type TurnLog, reasonOf, type TurnSettings } from "@factorify/provider-core";
import { type AgentRefusal, TOOL_SERVER, type ToolServer } from "@factorify/provider-core/node";
import { Effect, Option, type Schema } from "effect";
import type { AcpAgent } from "./index";
import { type Connection, errorText } from "./connection";
import { choicesOf, modelOption } from "./settings";
import { AUTH_REQUIRED, type ConfigOption, configOptionsOf, decodeCreated, decodeInitialized, type OpenedSession, openedSession, PROTOCOL_VERSION } from "./wire";

const SIGN_IN_TIMEOUT = "15 seconds";

const WHO_WE_ARE: InitializeRequest = {
  protocolVersion: PROTOCOL_VERSION,
  // It reads and runs what it does by itself, in its own sandbox.
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  clientInfo: { name: "factorify", version: "1" },
};

/** Where a conversation works, and the server of its turn's tools. No agent keeps the servers, so each turn names its own. */
const surroundings = (cwd: string, lent: ToolServer | undefined): NewSessionRequest => ({
  cwd,
  mcpServers: lent === undefined ? [] : [{ type: "http", name: TOOL_SERVER, url: lent.url, headers: [{ name: "Authorization", value: `Bearer ${lent.token}` }] }],
});

export interface Session {
  readonly id: string;
  readonly options: ReadonlyArray<ConfigOption>;
  readonly modes: OpenedSession["modes"];
}

const failureFrom =
  ({ info }: AcpAgent, log: TurnLog) =>
  (cause: AgentRefusal | TurnFailure): TurnFailure => {
    if (cause._tag === "TurnFailure") return cause;
    const message = errorText(cause);
    if (cause.code === AUTH_REQUIRED) return turnFailure("signed_out", `${info.displayName} is not signed in: ${message}`, log.facts());
    return turnFailure(reasonOf(message) ?? "failed", `${info.displayName} refused ${cause.method}: ${message}`, log.facts());
  };

/** `lent` is the server that a conversation is told of as it opens. */
export const sessionsOf = (agent: AcpAgent, link: Connection, log: TurnLog, lent?: ToolServer) => {
  const { displayName } = agent.info;
  const refused = failureFrom(agent, log);
  const ask = <M extends AgentRequestMethod>(method: M, params: AgentRequestParamsByMethod[M]) => link.request(method, params).pipe(Effect.mapError(refused));
  const understood = <A>(method: AgentRequestMethod, answer: Option.Option<A>): Effect.Effect<A, TurnFailure> =>
    Option.isSome(answer) ? Effect.succeed(answer.value) : turnFailure("failed", `${displayName} gave an answer to ${method} that the protocol does not have`);

  /** Try to open a conversation, naming the sign-in method if the agent wants that first. */
  const open = <M extends AgentRequestMethod>(method: M, params: AgentRequestParamsByMethod[M]): Effect.Effect<Schema.Json, TurnFailure> =>
    link.request(method, params).pipe(
      Effect.catchTag("AgentRefusal", (refusal) => {
        if (refusal.code !== AUTH_REQUIRED || agent.authMethodId === undefined) return Effect.fail(refusal);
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
    const { protocolVersion, agentCapabilities } = yield* understood("initialize", decodeInitialized(yield* ask("initialize", WHO_WE_ARE)));
    if (protocolVersion !== PROTOCOL_VERSION) {
      return yield* turnFailure("failed", `${displayName} speaks version ${protocolVersion} of the Agent Client Protocol, not ${PROTOCOL_VERSION}`);
    }
    // The protocol has a client name a server only to an agent that says it takes one of that kind.
    if (lent !== undefined && !agentCapabilities?.mcpCapabilities?.http) {
      const tools = lent.names.join(", ");
      return yield* turnFailure("unsupported", `${displayName} cannot be given this step's tools (${tools}): its program does not say that it takes tool servers over HTTP. A newer version of it may`);
    }
    return agentCapabilities ?? {};
  });

  const start = (cwd: string): Effect.Effect<Session, TurnFailure> =>
    Effect.gen(function* () {
      const created = yield* understood("session/new", decodeCreated(yield* open("session/new", surroundings(cwd, lent))));
      return { id: created.sessionId, options: configOptionsOf(created), modes: created.modes };
    });

  const reopen = (method: "session/resume" | "session/load", id: string, cwd: string): Effect.Effect<Session, TurnFailure> =>
    Effect.gen(function* () {
      const opened = openedSession(yield* open(method, { ...surroundings(cwd, lent), sessionId: id }));
      return { id, options: configOptionsOf(opened), modes: opened.modes };
    });

  const holds = ({ options }: Session, id: string, value: string | boolean) => options.find((option) => option.id === id)?.currentValue === value;

  /** The session with a setting changed. Changing one may change which others there are. */
  const choose = (session: Session, id: string, value: string | boolean): Effect.Effect<Session, TurnFailure> =>
    ask("session/set_config_option", { sessionId: session.id, configId: id, ...(typeof value === "boolean" ? { value, type: "boolean" } : { value }) }).pipe(
      Effect.map((answer) => {
        const now = configOptionsOf(openedSession(answer));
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

  return { ask, understood, greet, start, reopen, choose, chooseModel, applySettings, applySafeguards };
};
