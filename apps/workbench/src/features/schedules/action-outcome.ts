import { counted } from "@factorify/application/control-plane/schemas";
import { Schema } from "effect";

/** What is said of an action that the control plane took: a warning when it did not do what was asked. */
export const ActionToast = Schema.Struct({ tone: Schema.Literals(["success", "warning"]), message: Schema.String });
type ActionToast = typeof ActionToast.Type;

/**
 * Trigger Now answers 200 whether or not it created runs: skipped, buffered and duplicate
 * outcomes enqueue nothing, so only a triggered outcome with runs is a success.
 */
export const scheduleTriggerToast = (
  name: string,
  result: { readonly outcome: string; readonly createdRunIds: ReadonlyArray<string> },
): ActionToast => {
  const created = result.createdRunIds.length;
  if (result.outcome === "triggered" && created > 0) {
    return { tone: "success", message: `Triggered "${name}": ${counted(created, "run")} queued` };
  }
  if (result.outcome === "skipped") {
    return { tone: "warning", message: `"${name}" skipped: its previous runs are still active` };
  }
  if (result.outcome === "buffered") {
    return { tone: "warning", message: `"${name}" buffered: it runs when the active runs finish` };
  }
  return { tone: "warning", message: `"${name}" queued nothing: these runs already exist` };
};

/** Send Test answers 200 for every outcome; only an enqueued run is a success. */
export const webhookTestToast = (result: { readonly status: string; readonly detail: string }): ActionToast => ({
  tone: result.status === "enqueued" ? "success" : "warning",
  message: result.detail,
});
