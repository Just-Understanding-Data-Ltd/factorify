import { describe, expect, it } from "@effect/vitest";
import { Query } from "effect/ui";
import {
  ApproveNativeBudgetCommand,
  CancelNativeJobCommand,
  CreditsLedgerQuery,
  CreditsQuery,
  ReconcileNativeUsageCommand,
  RejectNativeBudgetCommand,
} from "@/queries";

const params = { tenantId: "org-1", id: "nj-1" };

// Each of these reserves, settles or releases credits on the server.
const creditMovingCommands = [
  ApproveNativeBudgetCommand.make({
    params,
    payload: { requestId: "breq-1", expectedRevision: 1, newBudgetCredits: 1500 },
  }),
  RejectNativeBudgetCommand.make({
    params,
    payload: { requestId: "breq-1", expectedRevision: 1 },
  }),
  ReconcileNativeUsageCommand.make({
    params,
    payload: { actionId: "act-1", actualCredits: 220, evidence: "invoice 42" },
  }),
  CancelNativeJobCommand.make({ params }),
];

describe("native job commands", () => {
  it.each(creditMovingCommands)("$name refreshes the credit balance and ledger", (command) => {
    expect(Query.invalidatesEntry(command, CreditsQuery, { tenantId: "org-1" })).toBe(true);
    expect(
      Query.invalidatesEntry(command, CreditsLedgerQuery, { tenantId: "org-1" }),
    ).toBe(true);
  });
});
