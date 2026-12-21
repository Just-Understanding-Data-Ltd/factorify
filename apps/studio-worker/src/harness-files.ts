import { copyFileSync, existsSync, lstatSync, readlinkSync, statSync } from "node:fs";

/**
 * Copy an optional harness config file into the isolated home, skipping links into ~/Desktop.
 * The copy happens only when the isolated file is missing or older than the source: Codex and
 * pi refresh OAuth tokens inside auth.json, and overwriting a refreshed copy on every turn
 * would bring back a refresh token that has already been used.
 */
export const safeCopyIfNotDesktop = (src: string, dest: string): void => {
  try {
    if (!existsSync(src)) return;
    const st = lstatSync(src);
    if (st.isSymbolicLink()) {
      const target = readlinkSync(src);
      if (target.includes("/Desktop/")) return;
    }
    if (existsSync(dest) && statSync(dest).mtimeMs >= statSync(src).mtimeMs) return;
    copyFileSync(src, dest);
  } catch {
    // Ignore optional config files
  }
};
