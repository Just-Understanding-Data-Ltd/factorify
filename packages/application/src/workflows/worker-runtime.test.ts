import { join, sep } from "node:path";
import { STOP_TIMEOUT_SEC } from "@factorify/config";
import { AGENT_KILL_GRACE_MS } from "@factorify/provider-core";
import { describe, expect, it } from "vitest";
import {
  abortedAttemptReport,
  completionFailureKind,
  leaseRenewalAbort,
  nextRenewDelayMs,
  paidCallRefusal,
  pendingOperatorTurn,
  runFolderPath,
  shutdownBudget,
} from "./worker-runtime";

const message = (role: string, contentText: string, attachmentsJson = "[]") => ({
  role,
  content_text: contentText,
  attachments_json: attachmentsJson,
});

describe("pendingOperatorTurn", () => {
  // @spec INV-DISPATCH-018
  it("treats a latest operator turn with attachments and no text as pending", () => {
    const attachmentOnly = message("user", "  ", JSON.stringify([{ artifactId: "art_1", mimeType: "image/png" }]));
    expect(pendingOperatorTurn([message("assistant", "hi"), attachmentOnly])).toBe(attachmentOnly);
    const withText = message("user", "Do it");
    expect(pendingOperatorTurn([withText])).toBe(withText);
  });

  it("finds no pending turn when the latest message is answered, empty or missing", () => {
    expect(pendingOperatorTurn([])).toBeUndefined();
    expect(pendingOperatorTurn([message("user", "Do it"), message("assistant", "Done")])).toBeUndefined();
    expect(pendingOperatorTurn([message("user", " ", "[]")])).toBeUndefined();
    expect(pendingOperatorTurn([message("user", "", "")])).toBeUndefined();
  });
});

describe("nextRenewDelayMs", () => {
  // @spec INV-DISPATCH-013
  it("renews within a third of the granted TTL whatever interval is configured", () => {
    expect(nextRenewDelayMs(30_000, 15)).toBe(5_000);
    expect(nextRenewDelayMs(30_000, 90)).toBe(30_000);
    expect(nextRenewDelayMs(1_000, 90)).toBe(1_000);
    for (const configured of [20, 1_000, 30_000, 600_000]) {
      for (const ttlSec of [0.3, 15, 60, 90, 3_600]) {
        const delay = nextRenewDelayMs(configured, ttlSec);
        expect(delay).toBeLessThanOrEqual((ttlSec * 1_000) / 3);
        expect(delay).toBeLessThanOrEqual(configured);
        expect(delay).toBeGreaterThan(0);
      }
    }
  });

  it("uses the configured interval until a TTL has been granted", () => {
    expect(nextRenewDelayMs(30_000, undefined)).toBe(30_000);
  });
});

describe("shutdownBudget", () => {
  const total = (budget: ReturnType<typeof shutdownBudget>) =>
    budget.drainTimeoutMs + budget.graceMs + budget.abortWaitMs + budget.deregisterTimeoutMs;

  // @spec INV-DISPATCH-014
  it("fits drain, grace, abort wait and deregister plus a second inside the time that launchd gives", () => {
    const most = (STOP_TIMEOUT_SEC - 1) * 1_000;
    const budget = shutdownBudget(undefined);
    expect(total(budget)).toBeLessThanOrEqual(most);
    expect(budget.abortWaitMs).toBeGreaterThan(AGENT_KILL_GRACE_MS);
    expect(budget.drainTimeoutMs).toBeGreaterThan(0);
    expect(budget.deregisterTimeoutMs).toBeGreaterThan(0);
    expect(total(shutdownBudget(12_000))).toBeLessThanOrEqual(most);
    expect(shutdownBudget(200).graceMs).toBe(200);
  });

  // @spec INV-DISPATCH-014
  it("stays within any stop timeout, whatever grace is asked for", () => {
    for (const stopTimeoutMs of [1_000, 5_000, 10_000, 20_000, 60_000]) {
      for (const requestedGraceMs of [undefined, 0, 500, 12_000, 1_000_000]) {
        const budget = shutdownBudget(requestedGraceMs, stopTimeoutMs);
        expect(total(budget) + 1_000, `${stopTimeoutMs}/${String(requestedGraceMs)}`).toBeLessThanOrEqual(stopTimeoutMs);
        for (const part of Object.values(budget)) expect(part).toBeGreaterThanOrEqual(0);
      }
    }
  });
});

describe("abortedAttemptReport", () => {
  const outcome = { stageId: "render", durationMs: 1_500, costMillicents: 1_200, providerId: "elevenlabs" };

  // @spec INV-DISPATCH-016
  it("reports one completion carrying the attempt's spend and attempt number", () => {
    expect(abortedAttemptReport({ runId: "run_1", attempt: 2 }, outcome, "lease_lost")).toEqual({
      runId: "run_1",
      attempt: 2,
      stageId: "render",
      ok: false,
      retryable: true,
      durationMs: 1_500,
      costMillicents: 1_200,
      providerId: "elevenlabs",
      errorSignature: "lease_lost",
      errorMessage: "Attempt aborted after it incurred cost: this attempt no longer holds the run's lease",
    });
    expect(abortedAttemptReport({ runId: "run_1", attempt: 2 }, outcome, "shutdown")).toMatchObject({
      attempt: 2,
      costMillicents: 1_200,
      errorSignature: "worker_shutdown",
      retryable: true,
    });
  });

  // @spec INV-DISPATCH-015, INV-DISPATCH-016
  it("reports nothing for an aborted attempt with no spend", () => {
    expect(abortedAttemptReport({ runId: "run_1", attempt: 2 }, { ...outcome, costMillicents: 0 }, "lease_lost")).toBeUndefined();
    expect(abortedAttemptReport({ runId: "run_1", attempt: 2 }, { stageId: "render", durationMs: 5 }, "shutdown")).toBeUndefined();
  });
});

describe("cancellation requested on renewal", () => {
  // @spec INV-DISPATCH-005
  it("aborts the attempt when the lease is lost or the run's cancellation is requested", () => {
    expect(leaseRenewalAbort({ renewed: true })).toBeUndefined();
    expect(leaseRenewalAbort({ renewed: true, cancelRequested: false })).toBeUndefined();
    expect(leaseRenewalAbort({ renewed: true, cancelRequested: true })).toBe("cancel_requested");
    expect(leaseRenewalAbort({ renewed: false, cancelRequested: true })).toBe("lease_lost");
  });

  it("reports a cancelled attempt even when it spent nothing", () => {
    expect(
      abortedAttemptReport({ runId: "run_1", attempt: 3 }, { stageId: "build", durationMs: 40 }, "cancel_requested"),
    ).toEqual({
      runId: "run_1",
      attempt: 3,
      stageId: "build",
      ok: false,
      durationMs: 40,
      errorSignature: "cancel_requested",
      errorMessage: "Attempt stopped: the run's cancellation was requested",
    });
  });
});

describe("paidCallRefusal", () => {
  const limits = { perRunMaxMillicents: 100, allowedBilledProviders: ["fal"], runSpentMillicents: 100 };

  it("names the limit in the signature, and refuses nothing without limits", () => {
    expect(paidCallRefusal(limits, { providerId: "fal", estimatedMillicents: 1 })).toEqual({
      errorSignature: "spend_refused:per-run",
      errorMessage: "Run AI spend cap exceeded (101 > 100 millicents)",
    });
    expect(paidCallRefusal(limits, { providerId: "other", estimatedMillicents: 1 })?.errorSignature).toBe("spend_refused:provider-blocked");
    expect(paidCallRefusal(limits, { providerId: "other", estimatedMillicents: 0 })).toBeUndefined();
    const today = { ...limits, perRunMaxMillicents: null, spendLimit: { cap: "queue", millicents: 100 } } as const;
    expect(paidCallRefusal(today, { providerId: "fal", estimatedMillicents: 1 })).toMatchObject({ errorSignature: "spend_refused:queue", retryable: true });
    expect(paidCallRefusal(undefined, { providerId: "other", estimatedMillicents: 1 })).toBeUndefined();
  });

  // @spec INV-DISPATCH-122
  it("names the budget of a workspace by a signature of its own, which is for good: trying again buys nothing", () => {
    for (const cap of ["workspace-run", "workspace-month"] as const) {
      const refusal = paidCallRefusal({ ...limits, perRunMaxMillicents: null, spendLimit: { cap, millicents: 100 } }, { providerId: "fal", estimatedMillicents: 1 });
      expect([refusal?.errorSignature, refusal?.errorMessage]).toEqual(["workspace_budget_exceeded", expect.stringContaining("Raise the budget and resume the run")]);
      expect(refusal).not.toHaveProperty("retryable");
    }
    expect(completionFailureKind("workspace_budget_exceeded")).toBe("budget");
    expect(completionFailureKind("spend_refused:per-run")).toBe("spend-refused");
  });
});

describe("runFolderPath", () => {
  const root = join("/tmp", "factorify-agent-workspaces");

  const at = (runId: string, controlPlaneUrl = "http://127.0.0.1:4320") => runFolderPath(root, { controlPlaneUrl, runId });

  // @spec INV-DISPATCH-017
  it("gives a run one folder under the root, which no other run shares, nor a run of that id on another control plane", () => {
    const folder = at("run_abc");
    expect(folder?.startsWith(`${root}${sep}`)).toBe(true);
    expect(at("run_abc")).toBe(folder);
    expect(at("run_other")).not.toBe(folder);
    expect(at("run_abc", "http://127.0.0.1:4420")).not.toBe(folder);
  });

  // @spec INV-DISPATCH-017
  it("refuses an unsafe run id", () => {
    for (const runId of [".", "..", "a/b", "../escape", "", ".hidden"]) expect(at(runId), runId).toBeUndefined();
  });
});
