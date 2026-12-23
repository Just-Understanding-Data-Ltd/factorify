/** Where the finished files of a run are kept, on the artifacts disk and in R2. */
import { isSafeRunId } from "./run-id";

/** A file at `<artifacts root>/<runId>/<folder>/<name>`, or at `runs/<runId>/<folder>/<name>` in R2. */
export interface PublishedFile {
  readonly runId: string;
  /** `attemptFolder`, or `attachments` for what an operator uploaded. */
  readonly folder: string;
  readonly name: string;
}

const FOLDER = /^(?:attempt-[1-9]\d*|attachments)$/;
/** Neither hidden, as an upload that is still arriving is, nor a name that Factorify never gives. */
const NAME = /^[\w-][\w.-]{0,254}$/;

/** The folder of what an attempt of a run published. */
export const attemptFolder = (attempt: number): string => `attempt-${attempt}`;

/** Whether Factorify keeps the finished files of a run in a folder of this name. */
export const isPublishedFolder = (folder: string): boolean => FOLDER.test(folder);

/** The published file that a path, a `file://` address or an `r2://` address ends in, if it is one. */
export const publishedFileAt = (address: string): PublishedFile | undefined => {
  const [name, folder, runId] = address.split("/").reverse();
  if (name === undefined || folder === undefined || runId === undefined) return undefined;
  return NAME.test(name) && !name.includes("..") && FOLDER.test(folder) && isSafeRunId(runId) ? { runId, folder, name } : undefined;
};

/** The file's place under the artifacts root, and under `runs/` in R2. */
export const publishedPath = ({ runId, folder, name }: PublishedFile): string => `${runId}/${folder}/${name}`;

export const publishedR2Key = (file: PublishedFile): string => `runs/${publishedPath(file)}`;

/** Where the control plane serves a file of a run. */
export const artifactUrl = (runId: string, filename: string): string => `/v1/artifacts/${encodeURIComponent(runId)}/${encodeURIComponent(filename)}`;

/** The last three parts of an address, which for a published file are its place. */
export const placeOf = (address: string): string => address.split("/").filter((part) => part !== "").slice(-3).join("/");

/** Equal for two names that a disk may take for one, as macOS does: whatever their case and however their letters are composed. */
export const foldName = (name: string): string => name.normalize("NFD").toUpperCase();

const NOT_SLASHES = "replace(uri, '/', '')";
const withoutLastPart = (address: string): string => `rtrim(rtrim(${address}, ${NOT_SLASHES}), '/')`;

/** `placeOf` a record's `uri` in small letters, in SQL. SQLite only uses an index on it for a query that has the same text. */
export const PLACE_SQL = `lower(ltrim(substr(uri, length(${withoutLastPart(withoutLastPart(withoutLastPart("uri")))}) + 1), '/'))`;
