/** How a time, a sum or a number of things is said to a person. A diagnosis, the CLI and the workbench say it alike. */
import { isSlowed } from "@domains/queues/api";

const UNITS = [
  ["day", 86_400_000],
  ["hour", 3_600_000],
  ["minute", 60_000],
  ["second", 1_000],
] as const;

/** What builds the workbench's page, in a checkout. */
export const BUILD_PAGE = "pnpm --filter @factorify/workbench build";

/** What starts a worker, on its machine. */
export const START_WORKER = "pnpm factorify worker start";

export const counted = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`;

/** What the judge made of a run. */
export const scoredText = (score: number, passMark: number, blockers: number | null | undefined): string =>
  `It scored ${score}, and the pass mark is ${passMark}.${blockers ? ` It fails ${counted(blockers, "hard blocker")}.` : ""}`;

/** One unit that says enough: "40 seconds", "1 minute", "85 minutes", "2 days". */
export const duration = (ms: number): string => {
  const [unit, size] = UNITS.find(([, each]) => ms >= 1.5 * each || Math.abs(ms - each) < each / 100) ?? (["second", 1_000] as const);
  const count = Math.round(ms / size);
  return count <= 0 ? "a moment" : counted(count, unit);
};

export const ago = (iso: string, now: number): string => `${duration(now - Date.parse(iso))} ago`;

/** "a, b and c", or "a, b and 4 more" once there are more than `most`. */
export const listed = (items: ReadonlyArray<string>, most = Number.POSITIVE_INFINITY): string => {
  const shown = items.length > most ? [...items.slice(0, most), `${items.length - most} more`] : items;
  return shown.length < 2 ? shown.join("") : `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
};

/** Names as they are written in code or settings: '"a", "b" and "c"'. */
export const quoted = (names: ReadonlyArray<string>): string => listed(names.map((name) => `"${name}"`));

export const dollars = (millicents: number): string => `$${(millicents / 100_000).toFixed(2)}`;

/** A size on a disk, in GB with one decimal: "3.4 GB". */
export const gigabytes = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

const MAX_LINE_CHARS = 300;
/** Text that may be long, such as an error, on one line. */
export const oneLine = (text: string): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS - 1)}…` : line;
};

/** With a full stop, unless something ends it already. */
export const sentence = (text: string): string => (/[.!?…]$/.test(text) ? text : `${text}.`);

/** What went wrong, and in brackets the signature a program knows it by. */
export const errorText = (message: string | undefined, signature: string | undefined): string => {
  if (message === undefined || message === signature) return signature ?? "it did not say why";
  return signature === undefined ? oneLine(message) : `${oneLine(message).replace(/\.$/, "")} (${signature})`;
};

/** Reasons that the control plane writes itself, as a person would say them. */
const REASONS: Readonly<Record<string, string>> = {
  parent_closed: "the run above it had ended",
  parent_sent_back: "the run above it went back to an earlier step",
};

const STATUS_WORDS: Readonly<Record<string, string>> = { "waiting-human-review": "waits for a person", timed_out: "timed out" };
/** A run's status: "running", "waits for a person". */
export const statusInWords = (status: string): string => STATUS_WORDS[status] ?? status;

/** Who stopped a run, and why when they said so, from what the event says that it closed with. */
export const endedBy = (
  actor: string,
  said: { readonly reason?: string | null | undefined; readonly requestedBy?: string | null | undefined; readonly requestReason?: string | null | undefined },
): { readonly who: string; readonly why: string | undefined } => {
  const why = said.requestReason ?? (said.reason === "cancel_requested" ? undefined : said.reason) ?? undefined;
  return { who: said.requestedBy ?? actor, why: why === undefined ? undefined : (REASONS[why] ?? why) };
};

/** A worker by its id, with the machine it is on. */
export const workerName = (workerId: string, host: string): string => `${workerId} (${host})`;

/** What last lowered the limit of a queue that adapts, by the signal the control plane keeps. */
const LOWERED_BY: Readonly<Record<string, string>> = {
  rate_limit: "a rate limit",
  overload: "an overloaded service",
  memory: "a lack of memory",
  timeout: "a timeout",
  unreachable: "a service that did not answer",
  slow: "steps slower than usual",
};
export const loweredBy = (signal: string): string => LOWERED_BY[signal] ?? signal;

/** Why a queue takes one run at a time, or undefined when it does not, or never took more. */
export const whySlowed = (
  {
    max_concurrency,
    consecutive_failures,
    last_failure_sig,
  }: { readonly max_concurrency: number; readonly consecutive_failures: number; readonly last_failure_sig: string | null },
  repeatedFailures: number,
): string | undefined => {
  if (max_concurrency <= 1 || !isSlowed({ consecutive_failures }, repeatedFailures)) return undefined;
  const failures = consecutive_failures === 1 ? "a run failed" : `${consecutive_failures} runs in a row failed the same way`;
  return `${failures}${last_failure_sig ? ` (${last_failure_sig})` : ""}. It speeds up again when a run passes or waits for a person.`;
};
