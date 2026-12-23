/** One claimed attempt's journal, kept by the control plane over HTTP. */
import { JournalError, type RunJournal } from "@factorify/sdk";
import { Effect } from "effect";
import { type ControlPlaneClient, isTransient, outcomeRetries, patiently, type WorkerClientError } from "./client";

/** Every operation is safe to repeat, so a short outage costs nothing. `onUnreadable` is told of an answer that this worker cannot read. */
export const makeRunJournal = (
  client: Pick<ControlPlaneClient, "openRun" | "startStep" | "finishStep" | "stopStep" | "askWait" | "leaveRun" | "finishRun">,
  lease: { readonly runId: string; readonly attempt: number },
  retryBaseMs?: number,
  onUnreadable?: (error: WorkerClientError) => void,
): RunJournal => {
  const once = <A>(call: Effect.Effect<A, WorkerClientError>): Effect.Effect<A, JournalError> =>
    call.pipe(
      Effect.tapError((err) => Effect.sync(() => { if (err.answer !== undefined) onUnreadable?.(err); })),
      Effect.mapError(
        (err) =>
          new JournalError({
            // 409: the lease has moved on. Any other refusal is the control plane's final answer.
            reason: isTransient(err) ? "unavailable" : err.status === 409 ? "lease_lost" : "refused",
            message: `${err.endpoint}: ${err.message}`,
          }),
      ),
    );
  const ask = <A>(call: Effect.Effect<A, WorkerClientError>): Effect.Effect<A, JournalError> =>
    once(patiently(call, outcomeRetries(retryBaseMs)));
  return {
    ...lease,
    open: ask(client.openRun(lease)),
    startStep: (step) => ask(client.startStep({ ...lease, ...step })),
    finishStep: (step) => ask(client.finishStep({ ...lease, ...step })),
    stopStep: (step) => once(client.stopStep({ ...lease, ...step })),
    askWait: (wait, insteadOf) => ask(client.askWait({ ...lease, wait, insteadOf })),
    leave: (because) => ask(client.leaveRun({ ...lease, because })),
    finish: (result) => ask(client.finishRun({ ...lease, ...result })),
  };
};
