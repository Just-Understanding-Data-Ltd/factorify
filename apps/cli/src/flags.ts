/** `--name value` and `--name=value` arguments, or the sentence that says which one is wrong. */
type Flags =
  | { readonly ok: true; readonly values: ReadonlyMap<string, string> }
  | { readonly ok: false; readonly message: string };

/** What a command line may hold. */
export interface Takes {
  /** How many arguments that belong to no flag, such as a run's id: the fewest and the most. */
  readonly words: readonly [least: number, most: number];
  /** Flags with a value: these, or any that is typed. */
  readonly values: ReadonlyArray<string> | "any";
  /** Flags without one. */
  readonly switches: ReadonlyArray<string>;
}

export interface CommandLine {
  readonly words: ReadonlyArray<string>;
  readonly values: ReadonlyMap<string, string>;
  readonly switches: ReadonlySet<string>;
}

interface Flag {
  readonly name: string;
  /** What follows `=`. */
  readonly inline: string | undefined;
}

const readFlag = (arg: string): Flag => {
  const eq = arg.indexOf("=");
  return eq === -1 ? { name: arg.slice(2), inline: undefined } : { name: arg.slice(2, eq), inline: arg.slice(eq + 1) };
};

/** A flag's value: what follows its `=`, or the next argument. Undefined when there is none. */
const valueOf = ({ inline }: Flag, next: string | undefined): string | undefined =>
  inline === undefined ? (next?.startsWith("--") ? undefined : next || undefined) : inline || undefined;

/** The arguments of a command that says what it takes, or the sentence that says which one is wrong. */
export const readCommandLine = (
  args: ReadonlyArray<string>,
  takes: Takes,
): { readonly ok: true; readonly line: CommandLine } | { readonly ok: false; readonly message: string } => {
  const words: Array<string> = [];
  const values = new Map<string, string>();
  const switches = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (/^-[^-]/.test(arg)) return { ok: false, message: `Unknown option: ${arg}` };
    if (!arg.startsWith("--")) {
      words.push(arg);
      continue;
    }
    const flag = readFlag(arg);
    if (takes.switches.includes(flag.name)) {
      if (flag.inline !== undefined) return { ok: false, message: `--${flag.name} takes no value` };
      switches.add(flag.name);
      continue;
    }
    if (flag.name === "" || (takes.values !== "any" && !takes.values.includes(flag.name))) return { ok: false, message: `Unknown option: --${flag.name}` };
    const value = valueOf(flag, args[i + 1]);
    if (value === undefined) return { ok: false, message: `--${flag.name} needs a value` };
    if (flag.inline === undefined) i += 1;
    values.set(flag.name, value);
  }
  const [least, most] = takes.words;
  if (words.length > most) return { ok: false, message: `Unexpected argument: ${words[most]}` };
  if (words.length < least) return { ok: false, message: "Something is missing" };
  return { ok: true, line: { words, values, switches } };
};

/** Every argument must be a flag with a value. The last of two flags with one name wins. */
export const readFlags = (args: ReadonlyArray<string>): Flags => {
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (!arg.startsWith("--")) return { ok: false, message: `Unexpected argument: ${arg}` };
    const flag = readFlag(arg);
    const value = valueOf(flag, args[i + 1]);
    // Only the name: what follows "=" may be a token.
    if (!flag.name || value === undefined) return { ok: false, message: `--${flag.name} needs a value` };
    if (flag.inline === undefined) i += 1;
    values.set(flag.name, value);
  }
  return { ok: true, values };
};
