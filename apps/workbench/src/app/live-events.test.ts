import { LIVE_EVENT_NAMES } from "@factorify/application/control-plane/schemas";
import { describe, expect, it } from "vitest";
import { refreshScopeForEvent, refreshScopeOnStreamConnect, staleScopes } from "./live-events";

describe("live events", () => {
  it("refreshes only what an event can change", () => {
    expect(LIVE_EVENT_NAMES).toContain("annotation.created");
    expect(LIVE_EVENT_NAMES).not.toContain("annotation.recorded");
    expect(refreshScopeForEvent("annotation.created")).toBe("all");
    expect(refreshScopeForEvent("review-settings.updated")).toBe("annotate");
    expect(refreshScopeForEvent("worker.registered")).toBe("dashboard");
    expect(refreshScopeForEvent("bandit.updated")).toBe("bandits");
    expect(refreshScopeForEvent("provider.updated")).toBe("providers");
    expect(refreshScopeForEvent("webhook.updated")).toBe("webhooks");
    // agent.stream fires for every streamed chunk; refetching every query each time stalls the UI.
    expect(refreshScopeForEvent("agent.stream")).toBe("conversation");
    expect(refreshScopeForEvent("run.created")).toBe("all");
    // Each is told in the list of notifications too, which every page counts.
    for (const event of ["andon.triggered", "notification.raised", "supervisor.updated", "factory.stopped"]) expect(refreshScopeForEvent(event)).toBe("all");
  });

  it("refreshes each part once for many events", () => {
    expect(staleScopes(["run.message", "run.message", "run.message"])).toEqual(["all"]);
    expect(staleScopes(["agent.stream", "worker.heartbeat", "agent.stream"])).toEqual(["conversation", "dashboard"]);
    expect(staleScopes(["agent.stream", "run.created", "worker.heartbeat"])).toEqual(["all"]);
    expect(staleScopes([])).toEqual([]);
  });
});

// A dropped event stream reconnected without refreshing anything, so the dashboard, queues and
// approval counts stayed stale for whatever happened while it was down.
describe("event stream reconnect", () => {
  it("refreshes everything on a reconnect, nothing on the first connect", () => {
    expect(refreshScopeOnStreamConnect(false)).toBeNull();
    expect(refreshScopeOnStreamConnect(true)).toBe("all");
  });
});
