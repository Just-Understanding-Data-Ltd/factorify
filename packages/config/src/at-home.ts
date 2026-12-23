import { homedir } from "node:os";

/** A path from a setting. A `~/` at its start is the home folder, as no shell has read it. */
export const atHome = (path: string, home: string = homedir()): string => path.replace(/^~(?=\/)/, () => home);
