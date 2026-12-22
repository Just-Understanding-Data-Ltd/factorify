/** Codex's home for background use: the user's sign-in, and of their settings only which model answers. */
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readlinkSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type IsolatedHome, makeIsolatedHome, safeCopyIfNotDesktop } from "@tx-agent-kit/provider-core/node";

const KEPT_SETTING = /^\s*(?:model|model_reasoning_effort|service_tier|model_provider|openai_base_url)\s*=/;
/** Where a service other than OpenAI's own is described. */
const KEPT_TABLE = "model_providers.";
const TABLE = /^\s*\[\[?\s*([A-Za-z][\w."' -]*)\]/;

/**
 * The lines of a `config.toml` that say which model answers, and where. The rest is left out: it can start
 * MCP servers, hooks, plugins and notifiers, trust folders and give instructions, all meant for the user's own work.
 */
export const modelSettings = (toml: string): string => {
  let table = "";
  const kept = toml.split(/\r?\n/).filter((line) => {
    table = TABLE.exec(line)?.[1] ?? table;
    return table === "" ? KEPT_SETTING.test(line) : table.startsWith(KEPT_TABLE);
  });
  return kept.map((line) => `${line}\n`).join("");
};

/** The user's file; nothing when there is none, or when it is a link to the Desktop, which macOS asks about. */
const readSettings = (file: string): string =>
  !existsSync(file) || (lstatSync(file).isSymbolicLink() && readlinkSync(file).includes("/Desktop/")) ? "" : readFileSync(file, "utf8");

/** Turns running at the same time share the file, so none may read half of it. */
const writeWhole = (file: string, text: string): void => {
  if ((existsSync(file) ? readFileSync(file, "utf8") : "") === text) return;
  const draft = `${file}.${randomUUID()}`;
  writeFileSync(draft, text);
  renameSync(draft, file);
};

export const isolateHome = (realHome: string, isolatedHome: string): IsolatedHome => {
  makeIsolatedHome(realHome, isolatedHome, [".codex"]);
  const codexHome = join(isolatedHome, ".codex");
  safeCopyIfNotDesktop(join(realHome, ".codex", "auth.json"), join(codexHome, "auth.json"));
  // Also when the user has no such file: an earlier version copied it whole.
  writeWhole(join(codexHome, "config.toml"), modelSettings(readSettings(join(realHome, ".codex", "config.toml"))));
  return { env: { HOME: isolatedHome, CODEX_HOME: codexHome } };
};
