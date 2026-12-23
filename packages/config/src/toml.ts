/** The part of TOML that config.toml uses, with the line of every table and setting. Lines count from 1. */

export type TomlValue = string | number | boolean | ReadonlyArray<string> | null;

export interface TomlSetting {
  readonly key: string;
  readonly value: TomlValue;
  readonly line: number;
}

export interface TomlTable {
  readonly name: string;
  /** Written as [[name]]: one of several with that name. */
  readonly isListed: boolean;
  readonly line: number;
  /** Where its last setting ends, so that comments after it stay with what follows. */
  readonly lastLine: number;
  readonly settings: ReadonlyArray<TomlSetting>;
}

export interface TomlDocument {
  /** In the order of the file. */
  readonly tables: ReadonlyArray<TomlTable>;
  /** Settings above the first table. */
  readonly loose: ReadonlyArray<TomlSetting>;
  /** What is neither a table nor a setting. */
  readonly unreadable: ReadonlyArray<{ readonly text: string; readonly line: number }>;
}

/**
 * Walks a TOML fragment outside of quoted strings ("basic" strings honour backslash escapes,
 * 'literal' strings do not) and calls visit for each unquoted character.
 */
const scanUnquoted = (raw: string, visit: (ch: string, i: number) => boolean | void): void => {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw.charAt(i);
    if (quote === '"' && ch === "\\") {
      i += 1;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (visit(ch, i) === true) return;
  }
};

const stripInlineComment = (raw: string): string => {
  let cut = raw.length;
  scanUnquoted(raw, (ch, i) => {
    if (ch !== "#") return false;
    cut = i;
    return true;
  });
  return raw.slice(0, cut).trim();
};

/** A line `key = old  # why` with another value, and its spaces and its comment kept. */
export const withValue = (line: string, value: string): string => {
  const from = line.indexOf("=") + 1;
  const old = stripInlineComment(line.slice(from));
  const at = old === "" ? from : line.indexOf(old, from);
  return `${line.slice(0, at)}${old === "" ? " " : ""}${value}${line.slice(at + old.length)}`;
};

/** Net count of unquoted '[' over ']', to tell when a multi-line array is complete. */
const bracketDepth = (raw: string): number => {
  let depth = 0;
  scanUnquoted(raw, (ch) => {
    if (ch === "[") depth += 1;
    else if (ch === "]") depth -= 1;
  });
  return depth;
};

const splitUnquotedCommas = (raw: string): ReadonlyArray<string> => {
  const parts: Array<string> = [];
  let from = 0;
  scanUnquoted(raw, (ch, i) => {
    if (ch !== ",") return;
    parts.push(raw.slice(from, i));
    from = i + 1;
  });
  parts.push(raw.slice(from));
  return parts;
};

const unquote = (p: string): string | null => {
  if (p.length >= 2 && p.startsWith('"') && p.endsWith('"')) {
    return p.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  if (p.length >= 2 && p.startsWith("'") && p.endsWith("'")) return p.slice(1, -1);
  return null;
};

const parseScalar = (raw: string): TomlValue => {
  const cleaned = stripInlineComment(raw);
  if (cleaned === "true") return true;
  if (cleaned === "false") return false;
  if (cleaned === "null" || cleaned === "") return null;
  const quoted = unquote(cleaned);
  if (quoted !== null) return quoted;
  if (cleaned.startsWith("[") && cleaned.endsWith("]")) {
    const items: Array<string> = [];
    for (const part of splitUnquotedCommas(cleaned.slice(1, -1))) {
      const p = part.trim();
      if (p.length === 0) continue;
      items.push(unquote(p) ?? p);
    }
    return items;
  }
  // TOML allows one underscore between digits (5_000_000); Number() does not.
  const digits = /^[+-]?\d+(?:_\d+)*(?:\.\d+(?:_\d+)*)?(?:[eE][+-]?\d+(?:_\d+)*)?$/.test(cleaned)
    ? cleaned.replace(/_/g, "")
    : cleaned;
  const num = Number(digits);
  return Number.isFinite(num) ? num : cleaned;
};

/** TOML ignores whitespace around a table name: `[ alerts ]` and `[[ queues ]]` are valid headers. */
const tableHeader = (line: string): Pick<TomlTable, "name" | "isListed"> | undefined => {
  const listed = /^\[\[\s*([a-zA-Z0-9_.-]+)\s*\]\]$/.exec(line)?.[1];
  if (listed !== undefined) return { name: listed, isListed: true };
  const name = /^\[\s*([a-zA-Z0-9_.-]+)\s*\]$/.exec(line)?.[1];
  return name === undefined ? undefined : { name, isListed: false };
};

/** Throws on a table header it cannot read, so that what is under it is never filed under the table before it. */
export const scanToml = (text: string): TomlDocument => {
  const tables: Array<Omit<TomlTable, "lastLine" | "settings"> & { lastLine: number; readonly settings: Array<TomlSetting> }> = [];
  const loose: Array<TomlSetting> = [];
  const unreadable: Array<TomlDocument["unreadable"][number]> = [];

  const lines = text.split(/\r?\n/).entries();
  for (const [index, rawLine] of lines) {
    const line = index + 1;
    // Comments may follow a header or a value; strip them before matching anything.
    let content = stripInlineComment(rawLine);
    if (!content) continue;
    if (content.startsWith("[")) {
      const header = tableHeader(content);
      if (header === undefined) throw new Error(`config.toml line ${line}: unrecognised table header ${content}`);
      tables.push({ ...header, line, lastLine: line, settings: [] });
      continue;
    }
    const equalsAt = content.indexOf("=");
    if (equalsAt <= 0) {
      unreadable.push({ text: content, line });
      continue;
    }
    let lastLine = line;
    // A multi-line array continues until its brackets balance.
    if (content.slice(equalsAt + 1).trim().startsWith("[")) {
      while (bracketDepth(content.slice(equalsAt + 1)) > 0) {
        const next = lines.next();
        if (next.done) break;
        lastLine = next.value[0] + 1;
        content = `${content} ${stripInlineComment(next.value[1])}`;
      }
    }
    const setting = { key: content.slice(0, equalsAt).trim(), value: parseScalar(content.slice(equalsAt + 1)), line };
    const table = tables.at(-1);
    if (table === undefined) loose.push(setting);
    else {
      table.settings.push(setting);
      table.lastLine = lastLine;
    }
  }
  return { tables, loose, unreadable };
};
