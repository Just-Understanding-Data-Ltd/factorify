import { beforeEach, describe, expect, it, vi } from "vitest";
import { delivery, outboundWebhook } from "../../testing/fixtures";
import { deliveryInWords, eventInWords, isShownFor, lastTryInWords, standingOf, turnedOffWhy, waitingInWords } from "./outbound-words";

const now = Date.parse("2026-12-21T15:30:00.000Z");
const failing = outboundWebhook({ lastStatus: "failed", lastAttemptAt: "2026-12-21T15:00:00.000Z", lastError: "The receiver answered 503", failureCount: 3, pendingDeliveries: 2 });
const turnedOff = outboundWebhook({ ...failing, enabled: false, lastError: "Turned off: 20 tries in a row failed. The last: the receiver answered 503.", failureCount: 20 });

describe("how an outbound webhook stands", () => {
  beforeEach(() => {
    vi.stubEnv("TZ", "Europe/London");
  });

  it("is on, off because a person said so, or off because nothing got through", () => {
    expect(standingOf(outboundWebhook())).toBe("active");
    expect(standingOf(outboundWebhook({ enabled: false }))).toBe("paused");
    // One that a person turned off while a try had failed was not turned off by the control plane.
    expect(standingOf({ ...failing, enabled: false })).toBe("paused");
    expect(standingOf(turnedOff)).toBe("turned-off");
    expect(turnedOffWhy(turnedOff)).toBe("20 tries in a row failed. The last: the receiver answered 503");
    expect(turnedOffWhy(failing)).toBeNull();
    // One that was turned on again keeps no word of it.
    expect(standingOf({ ...turnedOff, enabled: true })).toBe("active");
  });

  it("names what it is told of as a person says it, and an event that is not known by its own name", () => {
    expect(["run.waiting_for_review", "run.completed", "run.failed"].map(eventInWords)).toEqual(["waits for a review", "passes", "ends without passing"]);
    expect(eventInWords("webhook.ping")).toBe("a ping");
    expect(eventInWords("run.something_new")).toBe("run.something_new");
  });

  it("is listed for a workspace when it is told of its runs, which those for every run are too", () => {
    const [wide, acme, north] = [outboundWebhook(), outboundWebhook({ workspaceId: "acme" }), outboundWebhook({ workspaceId: "north" })];
    const shownFor = (workspace: string | undefined) => [wide, acme, north].filter((webhook) => isShownFor(webhook, workspace));
    expect(shownFor(undefined)).toEqual([wide, acme, north]);
    expect(shownFor("")).toEqual([wide, acme, north]);
    expect(shownFor("*")).toEqual([wide]);
    expect(shownFor("acme")).toEqual([wide, acme]);
    expect(shownFor("nobody")).toEqual([wide]);
  });

  it("says how the last try went", () => {
    expect(lastTryInWords(outboundWebhook(), now)).toEqual({ text: "Nothing sent yet", quiet: true });
    expect(lastTryInWords(outboundWebhook({ lastStatus: "delivered", lastAttemptAt: "2026-12-21T13:30:00.000Z" }), now)).toEqual({ text: "Delivered 2 hours ago", dot: "bg-emerald-400" });
    expect(lastTryInWords(failing, now)).toEqual({ text: "Failed 30 minutes ago", dot: "bg-red-400", detail: "3 tries in a row: The receiver answered 503" });
    expect(lastTryInWords({ ...failing, failureCount: 1 }, now).detail).toBe("The receiver answered 503");
    expect(lastTryInWords({ ...failing, failureCount: 1, lastError: null }, now).detail).toBe("");
    // A long answer of a receiver does not take the row over.
    expect(lastTryInWords({ ...failing, failureCount: 1, lastError: "x".repeat(500) }, now).detail).toHaveLength(160);
    expect(lastTryInWords(turnedOff, now).detail).toBe("20 tries in a row: 20 tries in a row failed. The last: the receiver answered 503");
  });

  it("says how much waits, and that it is kept while the webhook is off", () => {
    expect(waitingInWords(outboundWebhook())).toEqual({ text: "Nothing waits", quiet: true });
    expect(waitingInWords(outboundWebhook({ pendingDeliveries: 1 }))).toEqual({ text: "1 delivery waits" });
    expect(waitingInWords(failing)).toEqual({ text: "2 deliveries wait" });
    expect(waitingInWords(turnedOff)).toEqual({ text: "2 deliveries wait", detail: "Kept until it is turned on" });
  });
});

describe("what became of a delivery", () => {
  it("got through, at the first try or after more", () => {
    expect(deliveryInWords(delivery(), now)).toEqual({ dot: "bg-emerald-400", outcome: "Delivered", tries: "At the first try", answer: "HTTP 200", why: null });
    expect(deliveryInWords(delivery({ attempts: 3 }), now).tries).toBe("After 3 tries");
  });

  it("waits, for its first try or for the next one", () => {
    expect(deliveryInWords(delivery({ status: "pending", attempts: 0, responseStatus: null, nextAttemptAt: "2026-12-21T15:30:00.000Z", finishedAt: null }), now)).toEqual({
      dot: "bg-amber-400", outcome: "Waits", tries: "Not tried yet", answer: null, why: null,
    });
    expect(deliveryInWords(delivery({ status: "pending", attempts: 2, responseStatus: 503, lastError: "The receiver answered 503", nextAttemptAt: "2026-12-21T15:40:00.000Z", finishedAt: null }), now)).toEqual({
      dot: "bg-amber-400", outcome: "Waits", tries: "2 tries, next in 10 minutes", answer: "HTTP 503", why: "The receiver answered 503",
    });
  });

  it("was given up, with what the receiver said, cut where that is long", () => {
    expect(deliveryInWords(delivery({ status: "failed", attempts: 1, responseStatus: 410, lastError: "The receiver answered 410" }), now)).toEqual({
      dot: "bg-red-400", outcome: "Given up", tries: "1 try", answer: "HTTP 410", why: "The receiver answered 410",
    });
    expect(deliveryInWords(delivery({ status: "failed", attempts: 7, responseStatus: null, lastError: "y".repeat(900) }), now)).toMatchObject({ tries: "7 tries", answer: null, why: `${"y".repeat(299)}…` });
  });
});
