/** What a run of a typed workflow waits for, in words. */
import { isTerminalRunStatus } from "@factorify/application/control-plane/schemas";
import { type Artifact, ArtifactSchema, type ReviewFile, type ReviewSubject, type RunEntry } from "@factorify/sdk/protocol";
import { Schema } from "effect";
import { fmtDateTime } from "../../lib/format";
import { currentEntries } from "../../lib/run-entries";
import type { WorkflowHierarchyData, WorkflowRun } from "../../lib/types";

/** Something other than a review that makes a run go on. */
export interface RunWait {
  readonly title: string;
  readonly text: string;
  /** The signal it is, to send it. */
  readonly signal?: string;
  /** The run it is the end of, to open it. */
  readonly childRunId?: string;
}

/** Something that keeps a queued run from being started. */
export interface Obstacle {
  readonly title: string;
  readonly text: string;
  /** What to type on the control plane's machine, or on a worker's, to be rid of it. */
  readonly command?: string;
}

/** Everything a run waits for. */
export interface RunWaits {
  /** Those that can be answered now. */
  readonly reviews: ReadonlyArray<RunEntry>;
  readonly others: ReadonlyArray<RunWait>;
  readonly obstacles: ReadonlyArray<Obstacle>;
}

const waitOf = ({ kind, name, wakeAt, childRunId }: RunEntry, children: WorkflowHierarchyData["childrenTree"]): RunWait => {
  switch (kind) {
    case "timer":
      return { title: `The timer "${name}"${wakeAt === null ? "" : `, until ${fmtDateTime(wakeAt)}`}`, text: "The run goes on by itself then." };
    case "signal":
      return { title: `The signal "${name}"`, text: "The run goes on once somebody sends it.", signal: name };
    case "child": {
      const title = children.find(({ id }) => id === childRunId)?.title || name;
      return { title: `The child run "${title}"`, text: "This run goes on once that one has ended.", ...(childRunId === null ? {} : { childRunId }) };
    }
    default:
      return { title: name, text: "" };
  }
};

/** A diagnosis says what is wrong in its first sentence, and may end what to do with a command. */
const obstacleOf = ({ text, todo }: WorkflowRun["findings"][number]): Obstacle => {
  const [, title = text, more = ""] = /^(.+?[.!?])\s+(.+)$/s.exec(text) ?? [];
  const [, does = todo ?? "", command] = /^(.*?:) (pnpm .+)$/s.exec(todo ?? "") ?? [];
  return { title, text: [more, does].filter((said) => said !== "").join(" "), ...(command === undefined ? {} : { command }) };
};

/** One answer closes the reviews beside it. The workflow asks for those anew, once a worker has the run (INV-DUR-017). */
const ASKS_AGAIN: RunWait = { title: "A worker to take it up again", text: "Then it asks for the reviews that it still needs." };

/** What the run waits for, and what its diagnosis found in the way of a queued one. Nothing for a run that is over. */
export const describeWaits = ({ run, workflowRun, childrenTree, pendingApprovals }: Pick<WorkflowHierarchyData, "run" | "workflowRun" | "childrenTree" | "pendingApprovals">): RunWaits => {
  if (workflowRun === undefined || isTerminalRunStatus(run.status)) return { reviews: [], others: [], obstacles: [] };
  const waiting = currentEntries(workflowRun.entries).filter(({ status }) => status === "waiting");
  const asked = waiting.filter(({ kind }) => kind === "review");
  const reviews = asked.filter(({ name }) => pendingApprovals.some(({ gate_id: open }) => open === name));
  const others = waiting.flatMap((entry) => (entry.kind === "review" ? [] : [waitOf(entry, childrenTree)]));
  return {
    reviews,
    others: run.status === "queued" && asked.length > reviews.length ? [...others, ASKS_AGAIN] : others,
    obstacles: workflowRun.findings.filter(({ code }) => code !== "next_in_line").map(obstacleOf),
  };
};

const isArtifact = Schema.is(ArtifactSchema);

/** The files in a value, such as what a review shows. */
export const artifactsIn = (value: Schema.Json): ReadonlyArray<Artifact> =>
  isArtifact(value) ? [value] : typeof value === "object" && value !== null ? Object.values(value).flatMap(artifactsIn) : [];

/** Each thing in a value as text, a file by its address. */
const leavesOf = (value: Schema.Json): ReadonlyArray<string> =>
  isArtifact(value) ? [value.uri] : typeof value === "object" && value !== null ? Object.values(value).flatMap(leavesOf) : [String(value)];

const KINDS: Readonly<Record<string, string>> = { video: "film", image: "picture", audio: "sound" };

/** What there is to judge, in a word or two. Null when the workflow does not say. */
const judgedWords = (show: Schema.Json | undefined): string | null => {
  if (show === undefined) return null;
  if (typeof show === "string") return !/^\w+:\/\/\S+$/.test(show) ? "the text" : show.startsWith("http") ? null : "the file";
  const kinds = artifactsIn(show).map(({ mimeType }) => KINDS[mimeType.slice(0, mimeType.indexOf("/"))] ?? "file");
  if (kinds.length === 0) return null;
  const [first = "file"] = kinds;
  if (kinds.length === 1) return `the ${first}`;
  return `${kinds.length} ${kinds.every((kind) => kind === first) ? first : "file"}s`;
};

/** A review that waits: by what it is about, or as its workflow calls it. */
export const reviewWords = ({ name, show, startedAt }: Pick<RunEntry, "name" | "show" | "startedAt">): { readonly title: string; readonly text: string } => {
  const judged = judgedWords(show);
  const waited = `has waited for you since ${fmtDateTime(startedAt)}.`;
  return judged === null ? { title: `Your review: ${name}`, text: `It ${waited}` } : { title: `Your review of ${judged}`, text: `"${name}" ${waited}` };
};

/**
 * What a review asks to have judged: the files it names, and whatever else it says. When it names nothing, that is
 * what the review page has first.
 */
export const judgedIn = ({ show, main }: Pick<ReviewSubject, "show" | "main">): { readonly files: ReadonlyArray<ReviewFile>; readonly rest: Schema.Json } => {
  if (show === null) return { files: main, rest: null };
  const leaves = leavesOf(show);
  const isAt = (leaf: string) => ({ name }: ReviewFile) => leaf === name || leaf.endsWith(`/${name}`);
  return { files: main.filter((file) => leaves.some((leaf) => isAt(leaf)(file))), rest: leaves.every((leaf) => main.some(isAt(leaf))) ? null : show };
};
