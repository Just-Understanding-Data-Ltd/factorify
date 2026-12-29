import { describe, expect, it } from "vitest";
import { outboundWebhook } from "../../testing/fixtures";
import { isSentInTheClear, newOutboundDraft, type OutboundDraft, outboundDraftOf, readOutboundDraft } from "./outbound-draft";

const saved = outboundWebhook({ workspaceId: "acme", workbenchUrl: "https://factory.example" });
const filled: OutboundDraft = { ...newOutboundDraft(), name: "Billing", url: "https://billing.example/hooks" };
const typed = (over: Partial<OutboundDraft>, from: OutboundDraft = outboundDraftOf(saved)): OutboundDraft => ({ ...from, ...over });
const wrong = (over: Partial<OutboundDraft>) => readOutboundDraft({ ...filled, ...over }, null).wrong;

describe("the form of an outbound webhook", () => {
  it("begins with every event, for every run or for the workspace that the list is of", () => {
    expect(newOutboundDraft()).toEqual({ name: "", url: "", events: ["run.waiting_for_review", "run.completed", "run.failed"], workspaceId: "", workbenchUrl: "", enabled: true });
    expect(newOutboundDraft("acme").workspaceId).toBe("acme");
    expect(newOutboundDraft("*").workspaceId).toBe("");
  });

  it("is filled in with what a saved one has, with nothing for every run", () => {
    expect(outboundDraftOf(saved)).toEqual({ name: "Billing", url: "https://billing.example/hooks/factorify", events: ["run.completed", "run.failed"], workspaceId: "acme", workbenchUrl: "https://factory.example", enabled: true });
    expect(outboundDraftOf(outboundWebhook())).toMatchObject({ workspaceId: "", workbenchUrl: "" });
  });

  it("sends a new one as the control plane takes it", () => {
    expect(readOutboundDraft(filled, null)).toEqual({
      wrong: {},
      create: { name: "Billing", url: "https://billing.example/hooks", events: ["run.waiting_for_review", "run.completed", "run.failed"], workspaceId: "*", enabled: true },
    });
    // What is typed around it is left out, and the events are in the order that the control plane has them.
    expect(readOutboundDraft({ ...filled, name: "  Billing ", url: " https://billing.example/hooks ", events: ["run.failed", "run.completed"], workspaceId: " acme ", workbenchUrl: " https://factory.example ", enabled: false }, null).create).toEqual({
      name: "Billing", url: "https://billing.example/hooks", events: ["run.completed", "run.failed"], workspaceId: "acme", workbenchUrl: "https://factory.example", enabled: false,
    });
    expect(readOutboundDraft({ ...filled, workspaceId: "*" }, null).create?.workspaceId).toBe("*");
  });

  it("says what is missing before it says that anything is wrong", () => {
    expect(readOutboundDraft(newOutboundDraft(), null)).toEqual({ wrong: {}, lacks: "Give it a name" });
    expect(readOutboundDraft({ ...newOutboundDraft(), name: "Billing" }, null)).toEqual({ wrong: {}, lacks: "Say where it is sent" });
  });

  it("marks what the control plane would refuse", () => {
    expect(wrong({ name: "n".repeat(121) })).toEqual({ name: "A name has at most 120 characters" });
    expect(wrong({ url: "billing.example/hooks" })).toEqual({ url: "Give a whole address, such as https://example.com/hooks/factorify" });
    expect(wrong({ url: "ftp://billing.example/hooks" })).toEqual({ url: "An address begins with https:// or http://" });
    expect(wrong({ url: "javascript:alert(1)" })).toEqual({ url: "An address begins with https:// or http://" });
    expect(wrong({ url: "https://user:secret@billing.example/hooks" })).toEqual({ url: "Leave the user name and the password out of the address" });
    expect(wrong({ url: `https://billing.example/${"p".repeat(2048)}` })).toEqual({ url: "An address has at most 2048 characters" });
    expect(wrong({ events: [] })).toEqual({ events: "Choose at least one" });
    expect(wrong({ events: ["run.something_else"] })).toEqual({ events: "Choose at least one" });
    expect(wrong({ workspaceId: "two words" })).toEqual({ workspaceId: "A workspace id has 1 to 128 letters, digits and . _ - : @" });
    expect(wrong({ workbenchUrl: "factory" })).toEqual({ workbenchUrl: "Give a whole address, such as https://example.com/hooks/factorify" });
    expect(readOutboundDraft({ ...filled, events: [] }, null).create).toBeUndefined();
  });

  it("sends of a saved one what was changed and nothing else, so that what somebody else changed meanwhile stays", () => {
    expect(readOutboundDraft(outboundDraftOf(saved), saved)).toEqual({ wrong: {}, changes: {} });
    expect(readOutboundDraft(typed({ name: "Invoices" }), saved)).toEqual({ wrong: {}, changes: { name: "Invoices" } });
    expect(readOutboundDraft(typed({ events: ["run.failed", "run.completed"] }), saved).changes).toEqual({});
    expect(readOutboundDraft(typed({ events: ["run.completed"] }), saved).changes).toEqual({ events: ["run.completed"] });
    expect(readOutboundDraft(typed({ workspaceId: "" }), saved).changes).toEqual({ workspaceId: "*" });
    expect(readOutboundDraft(typed({ workspaceId: "north", enabled: false, url: "https://billing.example/v2" }), saved).changes).toEqual({ url: "https://billing.example/v2", workspaceId: "north", enabled: false });
    // An emptied address of the workbench is taken off, which nothing left out would do.
    expect(readOutboundDraft(typed({ workbenchUrl: "" }), saved).changes).toEqual({ workbenchUrl: null });
    expect(readOutboundDraft(typed({ name: "" }), saved)).toEqual({ wrong: {}, lacks: "Give it a name" });
  });

  it("knows an address that anyone on the way can read", () => {
    expect(isSentInTheClear("http://billing.example/hooks")).toBe(true);
    expect(isSentInTheClear(" http://billing.example/hooks ")).toBe(true);
    expect(isSentInTheClear("https://billing.example/hooks")).toBe(false);
    expect(isSentInTheClear("billing")).toBe(false);
  });
});
