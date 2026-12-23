/**
 * What an agent did between its messages, in words: one line for each step, what came of it once it is opened, and one
 * line for several of them.
 */
import { Schema } from "effect";
import { openingWords } from "@wb/components/shared/markdown";
import { parseJsonSafe } from "@wb/lib/format";
import type { AgentStreamItemRow } from "@wb/lib/types";

export type WorkState = "live" | "done" | "failed" | "stopped";

/** How a step of each kind is told: while it goes on, and by how it ended. */
const VERBS = {
  command: { live: "Running", done: "Ran", failed: "Failed", stopped: "Stopped" },
  edit: { live: "Editing", done: "Edited", failed: "Could not edit", stopped: "Stopped editing" },
  read: { live: "Reading", done: "Read", failed: "Could not read", stopped: "Stopped reading" },
  search: { live: "Searching", done: "Searched", failed: "Could not search", stopped: "Stopped searching" },
  web: { live: "Searching", done: "Searched", failed: "Could not search", stopped: "Stopped searching" },
  page: { live: "Opening", done: "Opened", failed: "Could not open", stopped: "Stopped opening" },
  agent: { live: "Asking", done: "Asked", failed: "Could not ask", stopped: "Stopped asking" },
  tool: { live: "Using", done: "Used", failed: "Failed", stopped: "Stopped" },
  thought: { live: "Thinking", done: "Thought", failed: "Thought", stopped: "Thought" },
} satisfies Readonly<Record<string, Readonly<Record<WorkState, string>>>>;
export type WorkKind = keyof typeof VERBS;

/** The tools that agents bring along, by what each does. Any other one was lent to the agent, and is named as it is called. */
const OWN_TOOLS = new Map(
  Object.entries({
    bash: "command", run_command: "command", run_shell_command: "command",
    edit: "edit", multiedit: "edit", write: "edit", notebookedit: "edit", write_file: "edit", write_to_file: "edit", replace: "edit", replace_file_content: "edit", multi_replace_file_content: "edit",
    read: "read", notebookread: "read", read_file: "read", read_many_files: "read", view_file: "read",
    grep: "search", glob: "search", ls: "search", find: "search", grep_search: "search", find_by_name: "search", list_dir: "search", list_directory: "search", search_file_content: "search", codebase_search: "search",
    websearch: "web", web_search: "web", search_web: "web", google_web_search: "web",
    webfetch: "page", web_fetch: "page", read_url_content: "page",
    task: "agent", agent: "agent",
  } as const),
);
/** What a step is when the agent does not name a tool. */
const BY_TYPE = new Map<string, WorkKind>([["command_execution", "command"], ["file_change", "edit"], ["web_search", "web"]]);

export interface WorkStep {
  readonly item: AgentStreamItemRow;
  readonly kind: WorkKind;
  readonly state: WorkState;
  /** What was done: "Ran pnpm test". */
  readonly line: string;
  /** What it was done to, by which a file that is read twice counts once. */
  readonly to: string;
  /** How long it took; null while it goes on, and when nobody knows. */
  readonly ms: number | null;
  /** How many lines an edit added and removed. */
  readonly changed: { readonly added: number; readonly removed: number } | null;
}

export interface ChangedLine {
  readonly sign: " " | "+" | "-";
  readonly text: string;
}

/** What there is to see of a step. An answer that was never kept is null. */
export type WorkDetail =
  | { readonly kind: "thought"; readonly text: string }
  | { readonly kind: "command"; readonly command: string; readonly output: string | null }
  | { readonly kind: "change"; readonly path: string; readonly lines: ReadonlyArray<ChangedLine>; readonly output: string | null }
  | { readonly kind: "call"; readonly given: ReadonlyArray<{ readonly name: string; readonly value: string }>; readonly output: string | null };

const AskedSchema = Schema.Struct({
  tool: Schema.optionalKey(Schema.String),
  input: Schema.optionalKey(Schema.Json),
  command: Schema.optionalKey(Schema.String),
  filePath: Schema.optionalKey(Schema.String),
});

/** Written by whoever ended a step that its agent had not: the worker at the end of the turn, or the control plane at that of the attempt. */
const CUT_SHORT = /Cut short: the (?:attempt|turn) ended first\.$/;
export const wasCutShort = ({ detail_text }: AgentStreamItemRow): boolean => CUT_SHORT.test(detail_text);
/** What an item says, without that. */
export const saidIn = (item: AgentStreamItemRow): string => (wasCutShort(item) ? item.detail_text.replace(CUT_SHORT, "").trimEnd() : item.detail_text);

/** What a step was asked and what came of it. One of Claude's from before the answers of tools were kept has what it was asked in the answer's place. */
const readStep = (item: AgentStreamItemRow) => {
  const { input, ...asked } = parseJsonSafe(AskedSchema, item.payload_json, {});
  const output = saidIn(item);
  const isOld = item.protocol === "claude-agent-rpc" && asked.tool !== undefined && input === undefined;
  return isOld ? { ...asked, input: parseJsonSafe(Schema.Json, output, null), output: null } : { ...asked, input: input ?? null, output };
};
type Read = ReturnType<typeof readStep>;

const fieldsOf = (input: Schema.Json): Schema.JsonObject => (typeof input === "object" && input !== null && !Array.isArray(input) ? parseJsonSafe(Schema.JsonObject, JSON.stringify(input), {}) : {});
/** The first of these parts of what a tool was given that is a text. */
const textIn = (fields: Schema.JsonObject, ...names: ReadonlyArray<string>): string => {
  for (const name of names) {
    const value = fields[name];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return "";
};

const kindOf = (item: AgentStreamItemRow, { tool, filePath }: Read): WorkKind => {
  if (item.item_type === "reasoning") return "thought";
  if (tool !== undefined) return OWN_TOOLS.get(tool.toLowerCase()) ?? "tool";
  return BY_TYPE.get(item.item_type) ?? (filePath === undefined ? "tool" : "read");
};

/** A command without the shell that runs it and the folder it is run in, both of which an agent writes before many of them. */
const commandLine = (command: string): string => {
  const [, , inside] = /^(?:\S*\/)?(?:ba|z|da)?sh\s+-l?c\s+(["'])([\s\S]*)\1$/.exec(command.trim()) ?? [];
  const [first = ""] = (inside ?? command).trim().replace(/^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*&&\s*/, "").split("\n");
  return first.trim();
};

const fileName = (path: string): string => path.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
const pageName = (url: string): string => (url.replace(/^https?:\/\/(?:www\.)?/, "").split(/[?#]/)[0] ?? "").replace(/\/$/, "");
const lentName = (tool: string): string => {
  const [, server, name] = /^mcp__(.+?)__(.+)$/.exec(tool) ?? [];
  return server === undefined || name === undefined ? tool : `${name} from ${server}`;
};

/** A thought in one line: the newest heading that the agent gave it, or else how it begins. */
const thoughtLine = (text: string, state: WorkState): string => {
  const heading = [...text.matchAll(/^[ \t]*\*\*(.+?)\*\*[ \t]*$/gm)].at(-1)?.[1];
  const opening = openingWords(heading ?? text.slice(0, 500));
  return (heading === undefined ? /^.+?[.!?](?=\s|$)/.exec(opening)?.[0] : undefined) ?? (opening || VERBS.thought[state]);
};

/** What a step was done to, in words. `own` is what an agent that names no tool calls the step. */
const targetOf = (kind: WorkKind, { tool, command, filePath, input }: Read, own: string): string => {
  const fields = fieldsOf(input);
  const about = (words: string) => (words === "" ? "" : ` for ${words}`);
  switch (kind) {
    case "command":
      return commandLine(command ?? (textIn(fields, "command", "cmd", "CommandLine") || own)) || "a command";
    case "edit":
    case "read":
      return fileName(filePath ?? textIn(fields, "file_path", "path", "notebook_path", "AbsolutePath", "TargetFile")) || own || "a file";
    case "search":
      return about(textIn(fields, "pattern", "query", "Query", "path")).trim() || "the files";
    case "web":
      return `the web${about(textIn(fields, "query"))}`;
    case "page":
      return pageName(textIn(fields, "url", "Url")) || "a page";
    case "agent":
      return ["another agent", textIn(fields, "description")].filter(Boolean).join(": ");
    default:
      return tool === undefined ? "a tool" : lentName(tool);
  }
};

const EditSchema = Schema.Struct({ old_string: Schema.String, new_string: Schema.String });
const ChangeSchema = Schema.Union([Schema.Struct({ edits: Schema.Array(EditSchema) }), EditSchema, Schema.Struct({ content: Schema.String })]);

const linesOf = (text: string): ReadonlyArray<string> => (text === "" ? [] : text.replace(/\n$/, "").split("\n"));
/** The lines that went and those that came, between the ones at the start and the end that stayed. */
const changedLines = (before: string, after: string): ReadonlyArray<ChangedLine> => {
  const [old, now] = [linesOf(before), linesOf(after)];
  const most = Math.min(old.length, now.length);
  let start = 0;
  while (start < most && old[start] === now[start]) start += 1;
  let end = 0;
  while (end < most - start && old.at(-1 - end) === now.at(-1 - end)) end += 1;
  const marked = (sign: ChangedLine["sign"], lines: ReadonlyArray<string>) => lines.map((text) => ({ sign, text }));
  return [...marked(" ", old.slice(0, start)), ...marked("-", old.slice(start, old.length - end)), ...marked("+", now.slice(start, now.length - end)), ...marked(" ", old.slice(old.length - end))];
};

/** What an edit changed; null when the agent does not say. */
const changeIn = (kind: WorkKind, { input }: Read): ReadonlyArray<ChangedLine> | null => {
  if (kind !== "edit") return null;
  const change = parseJsonSafe(Schema.NullOr(ChangeSchema), JSON.stringify(input), null);
  if (change === null) return null;
  if ("content" in change) return changedLines("", change.content);
  return ("edits" in change ? change.edits : [change]).flatMap(({ old_string, new_string }) => changedLines(old_string, new_string));
};

const timeOf = ({ duration_ms, created_at, updated_at }: AgentStreamItemRow, state: WorkState): number | null => {
  if (state === "live") return null;
  return duration_ms ?? (Date.parse(updated_at) - Date.parse(created_at) || null);
};

/** A step in one line. Its state is told apart, because an item does not know that its turn is over. */
export const stepOf = (item: AgentStreamItemRow, state: WorkState): WorkStep => {
  const read = readStep(item);
  const kind = kindOf(item, read);
  // An agent that names no tool gives the step a title of its own instead.
  const own = read.tool === undefined ? item.title.replaceAll("`", "").trim() : "";
  const to = kind === "thought" ? "" : targetOf(kind, read, own);
  const lines = changeIn(kind, read);
  const count = (sign: ChangedLine["sign"]) => lines?.filter((line) => line.sign === sign).length ?? 0;
  return {
    item,
    kind,
    state,
    line: kind === "thought" ? thoughtLine(saidIn(item), state) : kind === "tool" && own !== "" ? own : `${VERBS[kind][state]} ${to}`,
    to,
    ms: timeOf(item, state),
    changed: lines && { added: count("+"), removed: count("-") },
  };
};

/** What there is to see of a step that is opened. */
export const detailOf = (item: AgentStreamItemRow): WorkDetail => {
  const read = readStep(item);
  const kind = kindOf(item, read);
  const { output, input, command, filePath } = read;
  if (kind === "thought") return { kind, text: output ?? "" };
  const fields = fieldsOf(input);
  if (kind === "command") return { kind, command: command ?? (textIn(fields, "command", "cmd", "CommandLine") || item.title), output };
  const lines = changeIn(kind, read);
  if (lines !== null) return { kind: "change", path: filePath ?? textIn(fields, "file_path", "path"), lines, output };
  const given = Object.entries(fields).map(([name, value]) => ({ name, value: typeof value === "string" ? value : JSON.stringify(value) }));
  return { kind: "call", given: given.length > 0 || filePath === undefined ? given : [{ name: "file", value: filePath }], output };
};

const times = (count: number): string => (count === 1 ? "" : ` ${count} times`);
const counted = (count: number, one: string, several = `${one}s`): string => `${count} ${count === 1 ? one : several}`;

/** How several steps of one kind are counted. */
const COUNTS: Readonly<Record<WorkKind, (steps: ReadonlyArray<WorkStep>) => string>> = {
  command: ({ length }) => `ran ${counted(length, "command")}`,
  edit: (steps) => `edited ${counted(new Set(steps.map(({ to }) => to)).size, "file")}`,
  read: (steps) => `read ${counted(new Set(steps.map(({ to }) => to)).size, "file")}`,
  search: ({ length }) => `searched the files${times(length)}`,
  web: ({ length }) => `searched the web${times(length)}`,
  page: ({ length }) => `opened ${counted(length, "page")}`,
  agent: ({ length }) => `asked ${counted(length, "other agent")}`,
  tool: (steps) => {
    const [first, ...others] = new Set(steps.map(({ to }) => to));
    return others.length === 0 ? `used ${first}${times(steps.length)}` : `used ${counted(steps.length, "tool")}`;
  },
  thought: ({ length }) => `thought${times(length)}`,
};
/** What changed something says more of the work than what only looked at it. */
const SAYS_MOST: ReadonlySet<WorkKind> = new Set(["command", "edit", "agent", "tool"]);

const joined = (clauses: ReadonlyArray<string>): string => {
  const [first = "", second, ...rest] = clauses;
  if (second === undefined) return first;
  return rest.length === 0 ? `${first} and ${second}` : `${[first, second, ...rest.slice(0, -1)].join(", ")}, and ${rest.at(-1)}`;
};

/** What several steps were, in one line: the two kinds that say most, and how many other steps there were. */
export const summaryOf = (steps: ReadonlyArray<WorkStep>): string => {
  const told = steps.some(({ kind }) => kind !== "thought") ? steps.filter(({ kind }) => kind !== "thought") : steps;
  const kinds = [...new Set(told.map(({ kind }) => kind))];
  const chosen = new Set([...kinds.filter((kind) => SAYS_MOST.has(kind)), ...kinds.filter((kind) => !SAYS_MOST.has(kind))].slice(0, 2));
  const others = told.filter(({ kind }) => !chosen.has(kind)).length;
  const words = joined([
    ...kinds.filter((kind) => chosen.has(kind)).map((kind) => COUNTS[kind](told.filter((step) => step.kind === kind))),
    ...(others > 0 ? [`took ${counted(others, "other step")}`] : []),
  ]);
  return `${words.slice(0, 1).toUpperCase()}${words.slice(1)}`;
};
