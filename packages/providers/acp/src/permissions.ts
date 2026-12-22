import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

/** Something an agent asks leave to do. */
export interface PermissionAsk {
  /** The protocol's kind of tool, such as "read", "edit" or "execute"; undefined when the agent names none. */
  readonly kind: string | undefined;
  /** The files it says it touches. */
  readonly paths: ReadonlyArray<string>;
  readonly workspacePath: string;
}

/** Whether an agent may do what it asks. Nobody is watching a turn, so the answer is always given at once. */
export type PermissionPolicy = (ask: PermissionAsk) => boolean;

/** Where a path really leads, or undefined when that cannot be told. A link must not lead out of the workspace. */
const realPath = (path: string): string | undefined => {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
};

const isInside = (path: string, folder: string): boolean => {
  const root = realPath(folder);
  const target = realPath(resolve(folder, path));
  if (root === undefined || target === undefined) return false;
  const way = relative(root, target);
  return way !== ".." && !way.startsWith(`..${sep}`) && !isAbsolute(way);
};

/** Agents may think, and read files of their workspace. Everything else is refused, and so is a read that names no file. */
export const readWorkspaceOnly: PermissionPolicy = ({ kind, paths, workspacePath }) =>
  kind === "think" ||
  ((kind === "read" || kind === "search") && paths.length > 0 && paths.every((path) => isInside(path, workspacePath)));

/**
 * The option that carries an answer. Only one-time leave is ever given: a lasting one would outlive
 * the turn. Undefined when the agent offers no such option, which cancels its request.
 */
export const optionFor = (
  allowed: boolean,
  options: ReadonlyArray<{ readonly optionId: string; readonly kind: string }>,
): string | undefined => options.find(({ kind }) => kind === (allowed ? "allow_once" : "reject_once"))?.optionId;
