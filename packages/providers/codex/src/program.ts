/** `codex app-server`, started for one turn or one list of models, and ended with it. */
import type { ProviderInstance, TurnFailure, TurnLog } from "@factorify/provider-core";
import { agentEnvironment, configuredKey, crashOf, makeRpcConnection, prepared, type RpcListener, runProcess, TOOL_PATIENCE_SEC, TOOL_SERVER, TOOLS_TOKEN, type ToolServer } from "@factorify/provider-core/node";
import { Effect, Fiber } from "effect";
import type { Connection } from "./connection";
import { codexInfo } from "./info";
import { isolateHome } from "./home";

export const BIN = "codex";
export const HOME_VARIABLE = "CODEX_HOME";
/** For Codex to stop by itself, and save its conversation, before its program is ended. */
export const GOODBYE = "2 seconds";

type Settings = Readonly<Record<string, string | number | boolean | ReadonlyArray<string>>>;

/** Where the turn's own tools are. Codex takes their token by the name of its variable, so that no argument holds it. */
const toolSettings = ({ url, names }: ToolServer): Settings => ({
  [`mcp_servers.${TOOL_SERVER}.url`]: url,
  [`mcp_servers.${TOOL_SERVER}.bearer_token_env_var`]: TOOLS_TOKEN,
  [`mcp_servers.${TOOL_SERVER}.enabled_tools`]: names,
  // Nobody is there to approve a call, and these are the caller's own.
  [`mcp_servers.${TOOL_SERVER}.default_tools_approval_mode`]: "approve",
  // It opens no conversation without them.
  [`mcp_servers.${TOOL_SERVER}.required`]: true,
  [`mcp_servers.${TOOL_SERVER}.tool_timeout_sec`]: TOOL_PATIENCE_SEC,
});

/** The settings Codex is started with, which go before those of any file. */
const startSettings = ({ setup }: ProviderInstance, tools: ToolServer | undefined): Settings => ({
  // What the account or the machine has set up for the user is not for a turn.
  "features.apps": false,
  "features.plugins": false,
  "features.hooks": false,
  // Codex would start further turns by itself to reach a goal.
  "features.goals": false,
  ...(configuredKey(setup) === undefined
    ? {}
    : {
        // The operator's key is kept in memory only: a sign-in in this home stays as it is.
        cli_auth_credentials_store: "ephemeral",
        ...(setup.baseUrl ? { openai_base_url: setup.baseUrl } : {}),
      }),
  ...(tools ? toolSettings(tools) : {}),
});

/** Codex's program with a connection to it, ended when `use` is. */
export const withCodex = <A>(
  instance: ProviderInstance,
  { cwd: folder, log, tools, ...listener }: RpcListener & { readonly cwd: () => string; readonly log: TurnLog; readonly tools?: ToolServer | undefined },
  use: (link: Connection, cwd: string) => Effect.Effect<A, TurnFailure>,
): Effect.Effect<A, TurnFailure> =>
  Effect.gen(function* () {
    const { setup, host } = instance;
    const { process, cwd } = yield* prepared(codexInfo.displayName, () => {
      const env = agentEnvironment(
        // It takes its key in a request, so none is in its environment, and neither is one found on the machine.
        { homeVariable: HOME_VARIABLE, apiKeyEnv: () => ({}) },
        setup,
        { ...host.env, CODEX_API_KEY: undefined },
        isolateHome(host.home, host.isolatedHome),
      );
      const settings = Object.entries(startSettings(instance, tools)).flatMap(([name, value]) => ["-c", `${name}=${JSON.stringify(value)}`]);
      return { process: { bin: setup.binaryPath || BIN, args: ["app-server", ...settings], env: tools ? tools.within(env) : env }, cwd: folder() };
    });
    // Codex asks for approvals, answers and tools too. Nobody is there to give any, so all are refused.
    const link = makeRpcConnection(listener);
    return yield* Effect.acquireUseRelease(
      Effect.forkChild(
        runProcess({ process, cwd, onStart: link.open, onStdout: link.receive }).pipe(
          Effect.tap((end) => Effect.sync(() => link.lost(crashOf(codexInfo.displayName, process.bin, end, log)))),
        ),
      ),
      (program) => {
        const goodbye = Effect.suspend(() => {
          link.end();
          return Fiber.await(program).pipe(Effect.timeoutOption(GOODBYE));
        });
        return use(link, cwd).pipe(
          Effect.tap(() => goodbye),
          Effect.tapError(() => goodbye),
        );
      },
      (program) => Fiber.interrupt(program),
    );
  });
