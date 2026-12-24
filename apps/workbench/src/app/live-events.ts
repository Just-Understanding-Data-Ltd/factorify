import type { RefreshScope } from "@wb/lib/tags";

/** Which cached queries an event can make stale. */
export const refreshScopeForEvent = (eventType: string): RefreshScope => {
  // agent.stream arrives for every streamed chunk and only changes what a conversation shows.
  if (eventType === "agent.stream") return "conversation";
  if (eventType.startsWith("worker.")) return "dashboard";
  if (eventType.startsWith("gepa.") || eventType.startsWith("bandit.")) return "bandits";
  // An annotation can judge a run that is done, which changes the run and what it earned its arm.
  if (eventType.startsWith("approval.") || eventType.startsWith("review-settings.")) return "annotate";
  if (eventType.startsWith("provider.")) return "providers";
  if (eventType.startsWith("webhook.")) return "webhooks";
  return "all";
};

/** These parts and another, each once. "all" holds the others. */
export const withScope = (scopes: ReadonlyArray<RefreshScope>, scope: RefreshScope): ReadonlyArray<RefreshScope> =>
  scope === "all" || scopes.includes("all") ? ["all"] : scopes.includes(scope) ? scopes : [...scopes, scope];

/** Every part that one of these events can make stale. */
export const staleScopes = (eventTypes: ReadonlyArray<string>): ReadonlyArray<RefreshScope> =>
  eventTypes.map(refreshScopeForEvent).reduce(withScope, []);

/**
 * What to refresh when the event stream (re)connects. Events sent while it was down are lost (the
 * control plane also ends old streams at its subscriber cap and on restart), so a reconnect makes
 * every cached query suspect. The first connection needs nothing: the queries just loaded.
 */
export const refreshScopeOnStreamConnect = (connectedBefore: boolean): RefreshScope | null =>
  connectedBefore ? "all" : null;
