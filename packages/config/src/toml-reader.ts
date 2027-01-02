/** Reading the settings of a config.toml, and saying which of them do nothing. */
import type { ConfigWarning } from "./factorify-config.ts";
import type { TomlDocument, TomlSetting, TomlTable, TomlValue } from "./toml.ts";

export const shown = (value: TomlValue): string => {
  const text = typeof value === "string" || Array.isArray(value) ? JSON.stringify(value) : String(value);
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
};

const soUsed = (value: TomlValue): string => (value === null ? "so there is no limit" : `so ${shown(value)} is used`);

const either = (choices: ReadonlyArray<string>): string => `${choices.slice(0, -1).map(shown).join(", ")} or ${shown(choices.at(-1) ?? "")}`;

const headerOf = ({ name, isListed }: Pick<TomlTable, "name" | "isListed">): string => (isListed ? `[[${name}]]` : `[${name}]`);

/** With and without quotes. */
const WRITTEN_FLAGS: ReadonlyMap<TomlValue, boolean> = new Map<TomlValue, boolean>([[true, true], ["true", true], [false, false], ["false", false]]);

const asIs = <A>(value: A): A => value;

/** Boundary scalar parsers: parse TomlValue once into narrowed primitives. */
const parseNumber = (value: TomlValue): number | undefined => (typeof value === "number" ? value : undefined);
const parseQuotedNumber = (value: TomlValue): number | undefined =>
  typeof value === "string" && /^\d+(_\d+)*$/.test(value.trim()) ? Number(value.replaceAll("_", "")) : undefined;
const parseTextList = (value: TomlValue): ReadonlyArray<string> | undefined =>
  Array.isArray(value) ? value.filter((item) => typeof item === "string") : undefined;
const parseText = (value: TomlValue): string | undefined => (typeof value === "string" ? value.trim() : undefined);
const parseBoolean = (value: TomlValue): boolean | undefined => (typeof value === "boolean" ? value : undefined);
const parseLimit = (value: TomlValue): number | null | undefined =>
  value === null ? null : (parseNumber(value) ?? parseQuotedNumber(value));
const parsePayees = (value: TomlValue): ReadonlyArray<string> | undefined =>
  parseTextList(value) ?? (typeof value === "string" && /^[\w:.-]+$/.test(value) ? [value] : undefined);

export const between =
  (min: number, max = Infinity) =>
  (value: number): number =>
    Math.min(max, Math.max(min, value));

export const wholeBetween =
  (min: number, max = Infinity) =>
  (value: number): number =>
    Math.floor(between(min, max)(value));

interface TakeSpec<A extends TomlValue> {
  readonly key: string;
  readonly fallback: A;
  readonly kind: string;
  readonly pick: (value: TomlValue) => A | undefined;
  readonly fit?: ((value: A) => A) | undefined;
  readonly unread?: { readonly value: A; readonly so: string } | undefined;
}

/** The settings of one table, as the reader hands them out. */
export type TomlSettings = ReturnType<ReturnType<typeof makeTomlReader>["table"]>;

/**
 * Hands out the settings of each table that is asked for. What nobody has asked for by the end does nothing,
 * so there is no list of valid names to keep in step. `gone` says what does the work now of a setting that
 * once did something.
 */
export const makeTomlReader = (document: TomlDocument, gone: ReadonlyMap<string, string>) => {
  const warnings: Array<ConfigWarning> = [];
  const read = new Set<TomlSetting>();
  /** The tables that were asked for, and whether as [[one of several]]. */
  const asked = new Map<string, boolean>();

  const settingsOf = (table: string, settings: ReadonlyArray<TomlSetting>, headerLine?: number) => {
    const warn = (key: string, line: number, what: string) => {
      warnings.push({ line, setting: `${table}.${key}`, message: `${table}.${key} ${what}` });
    };

    const find = (key: string): TomlSetting | undefined => {
      const written = settings.filter((setting) => setting.key === key);
      const counts = written.at(-1);
      for (const setting of written) {
        if (counts && setting !== counts && !read.has(setting)) warn(key, setting.line, `is set again on line ${counts.line}, which counts.`);
        read.add(setting);
      }
      return counts;
    };

    /** The value that is written, made fit for use, or what counts when it is not of this kind. */
    const take = <A extends TomlValue>({ key, fallback, kind, pick, fit = asIs, unread }: TakeSpec<A>): A => {
      const usual = fit(fallback);
      const setting = find(key);
      if (setting === undefined) return usual;
      const { value, line } = setting;
      const picked = pick(value);
      if (picked === undefined) {
        const why = value === null ? "has no value" : `must be ${kind}, not ${shown(value)}`;
        warn(key, line, `${why}, ${unread?.so ?? soUsed(usual)}.`);
        return unread?.value ?? usual;
      }
      const used = fit(picked);
      if (used !== picked) warn(key, line, `cannot be ${shown(value)}, ${soUsed(used)}.`);
      return used;
    };

    return {
      number: (key: string, fallback: number, fit?: (value: number) => number): number =>
        take({ key, fallback, kind: "a number", pick: parseNumber, fit }),
      /** A number that something else says when it is not set, which `otherwise` names. */
      own: (key: string, otherwise: string, fit?: (value: number) => number): number | null =>
        take<number | null>({
          key,
          fallback: null,
          kind: "a number",
          pick: parseNumber,
          fit: (value) => (value === null || fit === undefined ? value : fit(value)),
          unread: { value: null, so: `so what ${otherwise} says is used` },
        }),
      /** A limit on what is spent. Null is no limit, which one that cannot be read must not turn into. */
      limit: (key: string, fallback: number | null): number | null =>
        take({
          key,
          fallback,
          kind: "a number",
          pick: parseLimit,
          fit: (most) => (most === null ? null : wholeBetween(0)(most)),
          unread: { value: 0, so: "so it counts as 0: nothing may be bought" },
        }),
      /** Whether the limits on what is spent hold. They do when this cannot be read. */
      limitsFlag: (key: string, fallback: boolean): boolean =>
        take({
          key,
          fallback,
          kind: "true or false",
          pick: (value) => WRITTEN_FLAGS.get(value),
          unread: { value: true, so: "so the spend limits are on" },
        }),
      /** Who may be paid. Without names it is anyone, so a list that cannot be read names `nobody`. */
      payees: (key: string, fallback: ReadonlyArray<string>, nobody: string): ReadonlyArray<string> =>
        take({
          key,
          fallback,
          kind: "a list in brackets",
          pick: parsePayees,
          unread: { value: [nobody], so: "so no provider may be paid" },
        }),
      flag: (key: string, fallback: boolean): boolean =>
        take({ key, fallback, kind: "true or false", pick: parseBoolean }),
      text: (key: string, fallback: string, fit?: (value: string) => string): string =>
        take({ key, fallback, kind: "text in quotes", pick: parseText, fit }),
      texts: (key: string, fallback: ReadonlyArray<string>): ReadonlyArray<string> =>
        take({ key, fallback, kind: "a list in brackets", pick: parseTextList }),
      choice: <const Choice extends string>(key: string, choices: ReadonlyArray<Choice>, fallback: Choice): Choice =>
        take({ key, fallback, kind: either(choices), pick: (value) => choices.find((choice) => choice === value) }),
      /** Text without which the whole [[table]] means nothing. */
      needed: (key: string): string | undefined => {
        const text = parseText(find(key)?.value ?? null);
        if (text) return text;
        const header = headerOf({ name: table, isListed: true });
        warnings.push({ line: headerLine ?? 1, setting: table, message: `This ${header} does nothing without ${key} = "...".` });
        for (const setting of settings) read.add(setting);
        return undefined;
      },
      /** What is written for a setting, for a table that says itself what is wrong with it. Undefined when it is not written. */
      written: (key: string): TomlValue | undefined => find(key)?.value,
      /** Say that this whole [[table]] does nothing, and why. */
      idle: (why: string): void => {
        warnings.push({ line: headerLine ?? 1, setting: table, message: `This ${headerOf({ name: table, isListed: true })} does nothing: ${why}` });
      },
      /** Where the setting is, when it is written at all. */
      lineOf: (key: string): number | undefined => find(key)?.line,
      /** Say of a setting that was read that it does nothing all the same. */
      warn: (key: string, what: string): void => {
        const setting = find(key);
        if (setting) warn(key, setting.line, what);
      },
    };
  };

  const tablesNamed = (name: string, isListed: boolean): ReadonlyArray<TomlTable> => {
    asked.set(name, isListed);
    return document.tables.filter((table) => table.name === name && table.isListed === isListed);
  };

  const unread = (table: string, { key, line }: TomlSetting): ConfigWarning => {
    const setting = `${table}.${key}`;
    const now = gone.get(setting);
    return { line, setting, message: now === undefined ? `${setting} does nothing: there is no such setting.` : `${setting} does nothing any more. ${now}` };
  };

  const unreadIn = (table: TomlTable): ReadonlyArray<ConfigWarning> => {
    const { name, line, settings } = table;
    const isListed = asked.get(name);
    if (isListed === table.isListed) return settings.filter((setting) => !read.has(setting)).map((setting) => unread(name, setting));
    if (settings.some(({ key }) => gone.has(`${name}.${key}`))) return settings.map((setting) => unread(name, setting));
    const what = settings.length === 0 ? `${headerOf(table)} does nothing` : `${headerOf(table)} and what is under it do nothing`;
    const why = isListed === undefined ? "there is no such table" : `write ${headerOf({ name, isListed })}`;
    return [{ line, setting: name, message: `${what}: ${why}.` }];
  };

  return {
    /** All that is written under [name]. */
    table: (name: string) => settingsOf(name, tablesNamed(name, false).flatMap(({ settings }) => settings)),
    /** Each [[name]] by itself. */
    list: (name: string) => tablesNamed(name, true).map(({ settings, line }) => settingsOf(name, settings, line)),
    /** What does nothing, or not what it says, by line. Ask once everything has been read. */
    warnings: (): ReadonlyArray<ConfigWarning> =>
      [
        ...warnings,
        ...document.loose.map(({ key, line }) => ({ line, setting: key, message: `${key} does nothing: it stands above the first table.` })),
        ...document.unreadable.map(({ text, line }) => ({
          line,
          setting: text,
          message: `${shown(text)} does nothing: a setting is written as name = value.`,
        })),
        ...document.tables.flatMap(unreadIn),
      ].sort((one, other) => one.line - other.line),
  };
};
