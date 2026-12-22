/** `--name value` and `--name=value` arguments, or the sentence that says which one is wrong. */
export type Flags =
  | { readonly ok: true; readonly values: ReadonlyMap<string, string> }
  | { readonly ok: false; readonly message: string };

/** Every argument must be a flag with a value. The last of two flags with one name wins. */
export const readFlags = (args: ReadonlyArray<string>): Flags => {
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (!arg.startsWith("--")) return { ok: false, message: `Unexpected argument: ${arg}` };
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    const value = eq === -1 ? args[++i] : arg.slice(eq + 1);
    // Only the name: what follows "=" may be a token.
    if (!name || !value || (eq === -1 && value.startsWith("--"))) return { ok: false, message: `--${name} needs a value` };
    values.set(name, value);
  }
  return { ok: true, values };
};
