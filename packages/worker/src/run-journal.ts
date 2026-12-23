/** One claimed attempt's journal, kept by the control plane over HTTP. */
import { JournalError, type RunJournal } from "@factorify/sdk";
import { Effect } from "effect";
import { type ControlPlaneClient, isTransient, patiently, type WorkerClientError } from "./client";

/** About a minute of retries at the 1 s default: every operation is safe to repeat, so a short outage costs nothing. */
export const makeRunJournal = (
  client: Pick<ControlPlaneClient, "openRun" | "startStep" | "finishStep" | "stopStep" | "askWait" | "leaveRun" | "finishRun">,
  lease: { readonly runId: string; readonly attempt: number },
  retryBaseMs = 1000,
): RunJournal => {
  const once = <A>(call: Effect.Effect<A, WorkerClientError>): Effect.Effect<A, JournalError> =>
    call.pipe(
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
    once(patiently(call, { baseMs: retryBaseMs, times: 6 }));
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
