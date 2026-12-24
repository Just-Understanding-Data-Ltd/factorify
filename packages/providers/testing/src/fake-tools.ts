/** Has a fake program use the tools of its turn, found where the real program is told of them. */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as Schema from "effect/Schema";
import type { SessionServer } from "./acp-plan.ts";
import { args, note, written } from "./fake-record.ts";

const NAME = "factorify";

export interface Given {
  readonly url: string;
  readonly authorization: string;
  /** Whether the agent may call a tool: its settings say so, or whoever it asks. */
  readonly allows: (tool: string) => boolean | Promise<boolean>;
}

const decode = <A, I>(schema: Schema.Codec<A, I>) => Schema.decodeUnknownSync(Schema.fromJsonString(schema));
const Server = Schema.Struct({ url: Schema.String, headers: Schema.Struct({ Authorization: Schema.String }) });

/** What follows a flag, as an argument of its own or after "=". */
const after = (flag: string): string | undefined =>
  args.includes(flag) ? args[args.indexOf(flag) + 1] : args.find((arg) => arg.startsWith(`${flag}=`))?.slice(flag.length + 1);
const variable = (name: string): string => process.env[name] ?? "";
const listed = (flag: string) => (tool: string) => (after(flag) ?? "").split(",").includes(`mcp__${NAME}__${tool}`);

/** Claude Code reads a server from an argument, and fills in ${VARIABLES}. */
const fromClaude = (config: string): Given | undefined => {
  const server = decode(Schema.Struct({ mcpServers: Schema.Record(Schema.String, Server) }))(config).mcpServers[NAME];
  const filled = (text: string) => text.replaceAll(/\$\{(\w+)\}/g, (_, name: string) => variable(name));
  return server && { url: filled(server.url), authorization: filled(server.headers.Authorization), allows: listed("--allowedTools") };
};

/** Codex reads one from settings given as arguments, and takes a token only by the name of its variable. */
const fromCodex = (): Given | undefined => {
  const setting = (key: string) => args.find((arg) => arg.startsWith(`mcp_servers.${NAME}.${key}=`))?.split("=").slice(1).join("=");
  const text = (key: string) => decode(Schema.String)(setting(key) ?? '""');
  if (setting("url") === undefined) return undefined;
  const enabled = decode(Schema.Array(Schema.String))(setting("enabled_tools") ?? "[]");
  return {
    url: text("url"),
    authorization: `Bearer ${variable(text("bearer_token_env_var"))}`,
    allows: (tool) => enabled.includes(tool) && text("default_tools_approval_mode") === "approve",
  };
};

/** pi runs an extension that registers one. */
const fromPi = (): Given | undefined => {
  const extension = args.find((arg) => arg.endsWith(".js"));
  if (extension === undefined || !args.includes("builtin:mcp")) return undefined;
  const registers = `import extension from ${JSON.stringify(pathToFileURL(extension).href)};
    extension({ registerMcpServer: (name, server) => process.stdout.write(JSON.stringify({ name, ...server })) });`;
  const { name, url, headers } = decode(Schema.Struct({ name: Schema.String, ...Server.fields }))(
    execFileSync(process.execPath, ["--input-type=module", "--eval", registers], { encoding: "utf8" }),
  );
  return name === NAME ? { url, authorization: headers.Authorization, allows: listed("--tools") } : undefined;
};

const OpenCodeSettings = Schema.Struct({
  permissions: Schema.Array(Schema.Struct({ action: Schema.String, effect: Schema.String })),
  mcp: Schema.optionalKey(Schema.Struct({ servers: Schema.Record(Schema.String, Server) })),
});
/** OpenCode reads one from its settings file, and fills in {env:VARIABLES}. The last permission that fits a tool decides. */
const fromOpenCode = (): Given | undefined => {
  const { permissions, mcp } = decode(OpenCodeSettings)(readFileSync(join(variable("XDG_CONFIG_HOME"), "opencode", "opencode.json"), "utf8"));
  const server = mcp?.servers[NAME];
  const filled = (text: string) => text.replaceAll(/\{env:(\w+)\}/g, (_, name: string) => variable(name));
  const fits = (action: string, tool: string) => (action.endsWith("*") ? `${NAME}_${tool}`.startsWith(action.slice(0, -1)) : action === `${NAME}_${tool}`);
  return (
    server && {
      url: filled(server.url),
      authorization: filled(server.headers.Authorization),
      allows: (tool) => permissions.filter(({ action }) => fits(action, tool)).at(-1)?.effect === "allow",
    }
  );
};

const AntigravityServers = Schema.Struct({
  mcpServers: Schema.Record(Schema.String, Schema.Struct({ serverUrl: Schema.String, headers: Schema.Struct({ Authorization: Schema.String }) })),
});
const AntigravitySettings = Schema.Struct({ permissions: Schema.Struct({ allow: Schema.Array(Schema.String) }) });
/** Antigravity reads one from a file in its home, and fills in nothing. A call that its settings do not allow is refused. */
const fromAntigravity = (): Given | undefined => {
  const file = join(variable("HOME"), ".gemini", "config", "mcp_config.json");
  const server = existsSync(file) ? decode(AntigravityServers)(readFileSync(file, "utf8")).mcpServers[NAME] : undefined;
  if (server === undefined) return undefined;
  const settings = after("--settings");
  const allowed = settings === undefined ? [] : decode(AntigravitySettings)(readFileSync(settings, "utf8")).permissions.allow;
  return { url: server.serverUrl, authorization: server.headers.Authorization, allows: (tool) => allowed.includes(`mcp(${NAME}/${tool})`) };
};

/** The server a conversation was opened with, as the Agent Client Protocol has it. Such an agent asks before each call. */
export const fromSession = (servers: ReadonlyArray<SessionServer>, allows: Given["allows"]): Given | undefined => {
  const server = servers.find(({ name }) => name === NAME);
  return server && { url: server.url, authorization: server.headers.find(({ name }) => name === "Authorization")?.value ?? "", allows };
};

/** The server that the program was told of as it was started. */
export const given = (): Given | undefined => {
  const config = after("--mcp-config");
  if (config !== undefined) return fromClaude(config);
  return fromCodex() ?? fromPi() ?? (variable("XDG_CONFIG_HOME") ? fromOpenCode() : fromAntigravity());
};

const Reply = Schema.Struct({
  result: Schema.Struct({
    tools: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String }))),
    content: Schema.optionalKey(Schema.Array(Schema.Struct({ text: Schema.String }))),
  }),
});

/** The recorded lines, with what the tool told the agent in the place of the answer. */
export const withToolAnswer = async (lines: string): Promise<string> => {
  const told = await answerOfTool();
  return told === undefined ? lines : lines.replaceAll("Hello there", told);
};

/** The tool that the file `tool` names, and its input. Undefined when there is no such file. */
export const wantedTool = () => {
  const wanted = written("tool");
  return wanted === undefined ? undefined : decode(Schema.Struct({ name: Schema.String, input: Schema.JsonObject }))(wanted);
};

/**
 * What the wanted tool told the agent, or why it could not be called. Undefined when none is wanted. `server` is
 * one that the agent was told of since it was started.
 */
export const answerOfTool = async (server = given()): Promise<string | undefined> => {
  if (server !== undefined) note("server", `${JSON.stringify({ url: server.url, token: server.authorization.replace(/^Bearer /, "") })}\n`);
  const wanted = wantedTool();
  if (wanted === undefined) return undefined;
  const { name, input } = wanted;
  if (server === undefined) return "It was given no tools";

  let session: string | null = null;
  const send = async (message: Schema.JsonObject): Promise<string> => {
    const response = await fetch(server.url, {
      method: "POST",
      headers: {
        authorization: server.authorization,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
        ...(session === null ? {} : { "mcp-session-id": session }),
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...message }),
    });
    session ??= response.headers.get("mcp-session-id");
    return response.text();
  };
  /** An answer comes as JSON, or as the last event of a stream. */
  const ask = async (id: number, method: string, params: Schema.JsonObject) => {
    const text = await send({ id, method, params });
    return decode(Reply)(text.startsWith("{") ? text : (text.split("\n").filter((line) => line.startsWith("data:")).at(-1)?.slice(5) ?? "")).result;
  };
  await ask(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "1" } });
  await send({ method: "notifications/initialized" });
  const { tools = [] } = await ask(2, "tools/list", {});
  if (!tools.some((tool) => tool.name === name)) return `There is no tool ${name}`;
  if (!(await server.allows(name))) return `It may not call ${name}`;
  const { content = [] } = await ask(3, "tools/call", { name, arguments: input });
  return content.map(({ text }) => text).join("");
};
