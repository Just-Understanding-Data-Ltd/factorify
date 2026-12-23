import { TurnFailure, type TurnFailureReason, type TurnTool } from "./contract";

/** 429 counts only as a number of its own: a time, a size, a line of a program or an id may have the same digits. */
export const isRateLimitMsg = (text: string): boolean =>
  /rate.?limit|(?<![\d.,])429(?![.,:]?\d|[a-z])|quota.?exceeded|usage limit|hit your (usage )?limit|overloaded/i.test(text);

const SIGNED_OUT =
  /not (?:logged|signed) in|(?:run|use) [`'"]?[\w -]*\/?login|please (?:log|sign) ?in|(?:authentication|login|sign-in) (?:is )?required|\bunauthorized\b|\b401\b|(?:invalid|no|incorrect|missing)[ _]api[ _]key/i;

const REFUSED = /(?:usage|content|safety) polic(?:y|ies)/i;

/** What an agent's error message says went wrong, when it is one of the kinds every agent has. */
export const reasonOf = (message: string): "rate_limited" | "signed_out" | "refused" | undefined =>
  isRateLimitMsg(message) ? "rate_limited" : SIGNED_OUT.test(message) ? "signed_out" : REFUSED.test(message) ? "refused" : undefined;

const MAY_WORK_LATER: ReadonlySet<TurnFailureReason> = new Set<TurnFailureReason>(["rate_limited", "crashed", "timed_out", "interrupted"]);

type Details = Partial<Pick<TurnFailure, "retryable" | "said" | "exitCode" | "nativeSessionId" | "costMillicents">>;

export const turnFailure = (reason: TurnFailureReason, message: string, details: Details = {}): TurnFailure =>
  new TurnFailure({ reason, message, retryable: MAY_WORK_LATER.has(reason), ...details });

/** Why an agent that cannot be lent tools cannot run a turn that has some. Without them it would answer as if it had looked. */
export const toolsRefused = (displayName: string, tools: ReadonlyArray<TurnTool> | undefined): TurnFailure | undefined =>
  tools?.length ? turnFailure("unsupported", `${displayName} cannot be given the tools of a step (${tools.map(({ name }) => name).join(", ")})`) : undefined;
