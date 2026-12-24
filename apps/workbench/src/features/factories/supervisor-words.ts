/** How the supervisor of a factory stands, in words. */
import { counted, DEFAULT_TRIES, sentence } from "@factorify/application/control-plane/schemas";
import { PROVIDER_CATALOG } from "@factorify/provider-registry/catalog";
import { DEFAULT_INSTANCE } from "@factorify/sdk/settings";
import { fmtDateTime, fmtDuration, fmtFromNow, fmtUsd } from "@wb/lib/format";
import type { Supervision } from "@wb/lib/types";

type Settings = NonNullable<Supervision["settings"]>;
type Launch = Supervision["launches"][number];

const looksAgain = (at: string, now: number | null): string => (now !== null && Date.parse(at) <= now ? "About to look" : `Looks again ${now === null ? fmtDateTime(at) : fmtFromNow(at, now)}`);

/** What it does now, or when it does something next. `dot` is the colour that it is told by as well. */
export const standingInWords = ({ doing, isEnding, isOn, launches, nextLookAt, notStarted, stopped }: Supervision, now: number | null): { readonly title: string; readonly text: string; readonly dot: string } => {
  if (isEnding) return { title: "Ending", text: "It was ended, and is gone as soon as its worker hears of it.", dot: "bg-amber-400" };
  // Between two looks it sleeps, and goes on with the same conversation.
  if (doing !== null && nextLookAt !== null && launches[0]?.status === "sleeping") return { title: looksAgain(nextLookAt, now), text: "It is not done yet: it waits to see how what it set going turns out.", dot: "bg-sky-400" };
  if (doing !== null) return { title: "At work", text: doing, dot: "bg-sky-400" };
  if (!isOn) {
    const text = stopped?.by === "supervisor" ? "It had stopped the factory, which stays so until you start it, or ask the supervisor to look." : "It only comes when you ask it to look.";
    return { title: "Turned off", text, dot: "bg-zinc-500" };
  }
  if (nextLookAt === null) return { title: "Not here yet", text: "It takes its place within a minute.", dot: "bg-zinc-500" };
  return {
    title: looksAgain(nextLookAt, now),
    text: notStarted === null ? "It is away until then, unless you ask it to look now." : `It was not started the last time. ${sentence(notStarted)}`,
    dot: "bg-emerald-400",
  };
};

const MAY = {
  fix: "It may stop the factory, change its code and start it again",
  stop: "It may stop the factory, and leaves it to you to start it again",
  tell: "It only tells you what it finds",
} as const;

/** What the code of the factory says of it. */
export const settingsInWords = ({ agent, every, may = "fix", test, tries = DEFAULT_TRIES }: Settings): string => {
  const { instanceId = DEFAULT_INSTANCE, model, reasoning } = agent;
  const who = [PROVIDER_CATALOG.find(({ id }) => id === instanceId)?.displayName ?? instanceId, model, reasoning && `${reasoning} reasoning`].filter((word) => word).join(", ");
  const fixes = may === "fix" ? `, with at most ${counted(tries, "change")} for one problem${test === undefined ? "" : `, each once "${test}" has passed`}` : "";
  return `Looks every ${every.replace(/^1 /, "")}, with ${who}. ${MAY[may]}${fixes}.`;
};

/** How a time that it was started went, how long that took and what it cost. */
export const launchInWords = ({ costMillicents, endedAt, startedAt, status }: Launch): string => {
  const how = endedAt === null ? "Under way" : status === "passed" ? "Done" : status === "cancelled" ? "Ended early" : "Broke off";
  const took = endedAt === null ? null : fmtDuration(Date.parse(endedAt) - Date.parse(startedAt));
  return [took === null ? how : `${how} after ${took}`, costMillicents > 0 && fmtUsd(costMillicents)].filter((words) => words).join(", ");
};
