/** The homes agy runs in: one that lasts, and one of its own for each turn with tools. */
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lenient } from "@factorify/provider-core";
import {
  leadsToDesktop,
  makeIsolatedHome,
  safeCopyIfNotDesktop,
  TOOL_PATIENCE_SEC,
  TOOL_SERVER,
  type ToolServer,
  type TurnHome,
} from "@factorify/provider-core/node";
import { Option, Schema } from "effect";

const GEMINI = ".gemini";
const CLI = join(GEMINI, "antigravity-cli");
const CONFIG = join(GEMINI, "config");

/** The entries of a folder; none when it is not there or may not be read. */
const entriesOf = (folder: string): ReadonlyArray<string> => {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
};

/** Link the entries of a folder into another, but for those named and links into ~/Desktop. Answers which it linked. */
const linkEntries = (from: string, to: string, without: ReadonlyArray<string>): ReadonlyArray<string> =>
  entriesOf(from).filter((entry) => {
    const source = join(from, entry);
    const target = join(to, entry);
    try {
      if (without.includes(entry) || existsSync(target) || leadsToDesktop(source)) return false;
      symlinkSync(source, target);
      return true;
    } catch {
      // It has gone since, or another turn linked it first
      return false;
    }
  });

const TURNS = "turns";
const SERVERS = "mcp_config.json";
const RULES = "rules-of-this-turn.json";
/** The folders of a turn's home, and what the turn has there for itself. The rest are links to the home that lasts. */
const OWN: ReadonlyArray<readonly [folder: string, entries: ReadonlyArray<string>]> = [
  ["", [GEMINI, TURNS]],
  [GEMINI, ["antigravity-cli", "config"]],
  // It keeps there what it has read of a server, by the server's name, where another turn would find these tools.
  [CLI, ["mcp"]],
  [CONFIG, [SERVERS, RULES]],
];
/** Where the next turn looks for the conversation. agy makes these folders when they are missing, which would be in the turn's home. */
const LASTING = [join(CLI, "conversations"), join(CLI, "brain"), join(CONFIG, "projects")];

const decodeSettings = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ permissions: lenient(Schema.Struct({ allow: lenient(Schema.Array(Schema.String)) })) })),
);
/** What the user's own settings allow. */
const allowedByUser = (settings: string): ReadonlyArray<string> =>
  existsSync(settings) ? (Option.getOrUndefined(decodeSettings(readFileSync(settings, "utf8")))?.permissions?.allow ?? []) : [];

/**
 * agy learns of its tool servers only from a file in its home, in which it fills in nothing: the file holds the
 * turn's address and token. So a turn with tools has a home for itself, which goes when the turn ends.
 */
const homeWithTools = (lasting: string, { url, token, names }: ToolServer): TurnHome => {
  const home = join(lasting, TURNS, randomUUID());
  for (const folder of LASTING) mkdirSync(join(lasting, folder), { recursive: true });
  const linked = OWN.flatMap(([folder, own]) => {
    mkdirSync(join(home, folder), { recursive: true, mode: 0o700 });
    return linkEntries(join(lasting, folder), join(home, folder), own).map((entry) => join(folder, entry));
  });
  // Nobody is there to ask, so agy refuses what no rule allows. A list given for one turn takes the place of the user's own.
  const allow = [...allowedByUser(join(lasting, CLI, "settings.json")), ...names.map((name) => `mcp(${TOOL_SERVER}/${name})`)];
  const toolConfig = join(home, CONFIG, RULES);
  writeFileSync(toolConfig, JSON.stringify({ permissions: { allow } }));
  const server = {
    serverUrl: url,
    headers: { Authorization: `Bearer ${token}` },
    timeoutSeconds: TOOL_PATIENCE_SEC,
    // Or it has to look a tool up before it can call it.
    tools: Object.fromEntries(names.map((name) => [name, { eager: true }])),
  };
  writeFileSync(join(home, CONFIG, SERVERS), JSON.stringify({ mcpServers: { [TOOL_SERVER]: server } }), { mode: 0o600 });

  const clear = () => {
    try {
      // agy may have put a new file in the place of a link, such as when it renews its sign-in.
      const isFile = (path: string) => lstatSync(join(home, path), { throwIfNoEntry: false })?.isFile() === true;
      for (const path of linked.filter(isFile)) safeCopyIfNotDesktop(join(home, path), join(lasting, path));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  };
  return { env: { HOME: home }, toolConfig, clear };
};

export const isolateHome = (realHome: string, isolatedHome: string, tools?: ToolServer): TurnHome => {
  makeIsolatedHome(realHome, isolatedHome, [GEMINI]);
  for (const folder of [GEMINI, ".config"]) linkEntries(join(realHome, folder), join(isolatedHome, folder), ["GEMINI.md", "config"]);
  return tools === undefined ? { env: { HOME: isolatedHome } } : homeWithTools(isolatedHome, tools);
};
