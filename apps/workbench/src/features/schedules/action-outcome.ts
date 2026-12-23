import { counted } from "@factorify/application/control-plane/schemas";
import { Schema } from "effect";

/** What is said of an action that the control plane took: a warning when it did not do what was asked. */
export const ActionToast = Schema.Struct({ tone: Schema.Literals(["success", "warning"]), message: Schema.String });
type ActionToast = typeof ActionToast.Type;

const WHY_NOTHING: Readonly<Record<string, string>> = {
  skipped: "its last run is still going",
  buffered: "it waits until its last run has ended",
  duplicate: "these runs are there already",
};

/**
 * "Run now" answers 200 whether or not it created runs: skipped, buffered and duplicate outcomes start nothing,
 * so only a triggered outcome with runs is a success.
 */
export const scheduleTriggerToast = (
  name: string,
  { outcome, createdRunIds }: { readonly outcome: string; readonly createdRunIds: ReadonlyArray<string> },
): ActionToast =>
  outcome === "triggered" && createdRunIds.length > 0
    ? { tone: "success", message: `"${name}" started ${counted(createdRunIds.length, "run")}` }
    : { tone: "warning", message: `"${name}" started nothing: ${WHY_NOTHING[outcome] ?? outcome}` };

/** Send Test answers 200 for every outcome; only an enqueued run is a success. */
export const webhookTestToast = (result: { readonly status: string; readonly detail: string }): ActionToast => ({
  tone: result.status === "enqueued" ? "success" : "warning",
  message: result.detail,
});
