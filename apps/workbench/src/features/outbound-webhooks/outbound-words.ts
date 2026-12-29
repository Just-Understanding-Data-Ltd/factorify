/** What an outbound webhook is and how it fares, in words: whom it is told of, how its last try went, and what became of each delivery. */
import { counted, EVERY_WORKSPACE, PING_EVENT } from "@factorify/application/control-plane/schemas";
import { fmtAgo, fmtFromNow } from "@wb/lib/format";
import type { OutboundDelivery, OutboundWebhookView } from "@wb/lib/types";

/** What the control plane begins `lastError` with when it turned a webhook off itself. */
const TURNED_OFF = "Turned off: ";

/** On, off because a person said so, or off because nothing got through to it. */
export type Standing = "active" | "paused" | "turned-off";

export const standingOf = ({ enabled, lastError }: Pick<OutboundWebhookView, "enabled" | "lastError">): Standing =>
  enabled ? "active" : lastError?.startsWith(TURNED_OFF) ? "turned-off" : "paused";

export const STANDING_WORDS: Readonly<Record<Standing, string>> = { active: "Active", paused: "Paused", "turned-off": "Turned off" };

/** Why the control plane turned it off, or null when it did not. */
export const turnedOffWhy = (webhook: Pick<OutboundWebhookView, "enabled" | "lastError">): string | null =>
  standingOf(webhook) === "turned-off" ? (webhook.lastError ?? "").slice(TURNED_OFF.length).replace(/[.\s]+$/, "") : null;

/** What each event says of a run, after "when a run". An event that is not known says its own name. */
const EVENTS: Readonly<Record<string, string>> = {
  "run.waiting_for_review": "waits for a review",
  "run.completed": "passes",
  "run.failed": "ends without passing",
};
export const eventInWords = (event: string): string => (event === PING_EVENT ? "a ping" : (EVENTS[event] ?? event));

/** Whether a webhook is told of every run. */
export const isForEveryRun = ({ workspaceId }: Pick<OutboundWebhookView, "workspaceId">): boolean => workspaceId === EVERY_WORKSPACE;

/**
 * Whether a list that asks for `workspace` shows a webhook: all of them without one, those for every run with "*",
 * and else those that are told of the runs of that workspace, which the ones for every run are too.
 */
export const isShownFor = (webhook: Pick<OutboundWebhookView, "workspaceId">, workspace: string | undefined): boolean =>
  !workspace || webhook.workspaceId === workspace || (workspace !== EVERY_WORKSPACE && isForEveryRun(webhook));

/** A fact of a row: what it says, what is said under it, a dot of a colour before it, and whether it says that nothing goes on. */
interface Fact {
  readonly text: string;
  readonly detail?: string;
  readonly dot?: string;
  readonly quiet?: boolean;
}

const clipped = (text: string, most = 160): string => (text.length > most ? `${text.slice(0, most - 1)}…` : text);

/** How the last try went, and when. */
export const lastTryInWords = ({ failureCount, lastAttemptAt, lastError, lastStatus, ...webhook }: OutboundWebhookView, now: number): Fact => {
  if (lastAttemptAt === null) return { text: "Nothing sent yet", quiet: true };
  if (lastStatus === "delivered") return { text: `Delivered ${fmtAgo(lastAttemptAt, now)}`, dot: "bg-emerald-400" };
  const why = turnedOffWhy({ enabled: webhook.enabled, lastError }) ?? lastError;
  return {
    text: `Failed ${fmtAgo(lastAttemptAt, now)}`,
    dot: "bg-red-400",
    detail: [failureCount > 1 ? `${failureCount} tries in a row` : null, why === null ? null : clipped(why)].filter((part) => part !== null).join(": "),
  };
};

/** How much waits to be sent to it. */
export const waitingInWords = ({ enabled, pendingDeliveries: waiting }: OutboundWebhookView): Fact =>
  waiting === 0 ? { text: "Nothing waits", quiet: true } : { text: `${counted(waiting, "delivery", "deliveries")} ${waiting === 1 ? "waits" : "wait"}`, ...(enabled ? {} : { detail: "Kept until it is turned on" }) };

/** How a delivery stands: its colour, what became of it in a word, and the rest of what there is to say. */
export const deliveryInWords = (
  { attempts, lastError, nextAttemptAt, responseStatus, status }: OutboundDelivery,
  now: number,
): { readonly dot: string; readonly outcome: string; readonly tries: string; readonly answer: string | null; readonly why: string | null } => {
  const answer = responseStatus === null ? null : `HTTP ${responseStatus}`;
  const why = lastError === null ? null : clipped(lastError, 300);
  const tried = attempts === 0 ? "Not tried yet" : attempts === 1 ? "1 try" : `${attempts} tries`;
  if (status === "delivered") return { dot: "bg-emerald-400", outcome: "Delivered", tries: attempts <= 1 ? "At the first try" : `After ${attempts} tries`, answer, why };
  if (status === "failed") return { dot: "bg-red-400", outcome: "Given up", tries: tried, answer, why };
  return { dot: "bg-amber-400", outcome: "Waits", tries: nextAttemptAt === null || attempts === 0 ? tried : `${tried}, next ${fmtFromNow(nextAttemptAt, now)}`, answer, why };
};
