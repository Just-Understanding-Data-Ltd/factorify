import { join, sep } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  abortedAttemptReport,
  AGENT_KILL_GRACE_MS,
  agentWorkspacePath,
  isRetryableStatus,
  leaseRenewalAbort,
  nextRenewDelayMs,
  pendingOperatorTurn,
  shutdownBudget,
  spawnUnlessAborted,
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

describe("spawnUnlessAborted", () => {
  // @spec INV-DISPATCH-015
  it("never spawns once the attempt's abort signal has fired", () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const spawn = vi.fn(() => ({ pid: 1 }));
    expect(spawnUnlessAborted(ctrl.signal, spawn, () => undefined)).toBeUndefined();
    expect(spawn).not.toHaveBeenCalled();
  });

  // @spec INV-DISPATCH-015
  it("stops the spawned process on a later abort, and not after release", () => {
    const ctrl = new AbortController();
    const stop = vi.fn<() => void>();
    const spawned = spawnUnlessAborted(ctrl.signal, () => ({ pid: 7 }), stop);
    expect(spawned?.process).toEqual({ pid: 7 });
    ctrl.abort();
    ctrl.abort();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledWith({ pid: 7 });

    const later = new AbortController();
    const stopLater = vi.fn<() => void>();
    spawnUnlessAborted(later.signal, () => ({ pid: 8 }), stopLater)?.release();
    later.abort();
    expect(stopLater).not.toHaveBeenCalled();
  });

  it("spawns without a signal", () => {
    expect(spawnUnlessAborted(undefined, () => ({ pid: 9 }), () => undefined)?.process).toEqual({ pid: 9 });
  });
});

describe("isRetryableStatus", () => {
  // @spec INV-DISPATCH-012
  it("retries network errors, 408, 425, 429 and 5xx, and no other 4xx", () => {
    expect(isRetryableStatus(undefined)).toBe(true);
    for (const status of [408, 425, 429, 500, 502, 503, 504, 599]) expect(isRetryableStatus(status), String(status)).toBe(true);
    for (let status = 400; status < 500; status += 1) {
      if (status === 408 || status === 425 || status === 429) continue;
      expect(isRetryableStatus(status), String(status)).toBe(false);
    }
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
  it("fits drain, grace, abort wait and deregister plus a second inside launchd's 20 s", () => {
    const budget = shutdownBudget(undefined);
    expect(total(budget)).toBeLessThanOrEqual(19_000);
    expect(budget.abortWaitMs).toBeGreaterThan(AGENT_KILL_GRACE_MS);
    expect(budget.drainTimeoutMs).toBeGreaterThan(0);
    expect(budget.deregisterTimeoutMs).toBeGreaterThan(0);
    expect(total(shutdownBudget(12_000))).toBeLessThanOrEqual(19_000);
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
  const outcome = { stageId: "render", stageKind: "render", durationMs: 1_500, costMillicents: 1_200, providerId: "elevenlabs" };

  // @spec INV-DISPATCH-016
  it("reports one completion carrying the attempt's spend and attempt number", () => {
    expect(abortedAttemptReport({ runId: "run_1", attempt: 2 }, outcome, "lease_lost")).toEqual({
      runId: "run_1",
      attempt: 2,
      stageId: "render",
      stageKind: "render",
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

  // @spec INV-DISPATCH-016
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
      abortedAttemptReport({ runId: "run_1", attempt: 3 }, { stageId: "build", stageKind: "agent", durationMs: 40 }, "cancel_requested"),
    ).toEqual({
      runId: "run_1",
      attempt: 3,
      stageId: "build",
      stageKind: "agent",
      ok: false,
      durationMs: 40,
      errorSignature: "cancel_requested",
      errorMessage: "Attempt stopped: the run's cancellation was requested",
    });
  });
});

describe("agentWorkspacePath", () => {
  const root = join("/tmp", "factorify-agent-workspaces");

  // @spec INV-DISPATCH-017
  it("gives each attempt of a run its own workspace under the root", () => {
    const first = agentWorkspacePath(root, "run_abc", 1);
    const second = agentWorkspacePath(root, "run_abc", 2);
    expect(first).toBe(join(root, "run_abc", "attempt-1"));
    expect(second).toBe(join(root, "run_abc", "attempt-2"));
    expect(first).not.toBe(second);
    expect(agentWorkspacePath(root, "run_other", 1)).not.toBe(first);
    expect(second?.startsWith(`${root}${sep}`)).toBe(true);
  });

  // @spec INV-DISPATCH-017
  it("refuses an unsafe run id", () => {
    for (const runId of [".", "..", "a/b", "../escape", "", ".hidden"]) {
      expect(agentWorkspacePath(root, runId, 1), runId).toBeUndefined();
    }
  });
});
