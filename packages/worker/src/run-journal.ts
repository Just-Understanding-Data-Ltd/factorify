/** One claimed attempt's journal, kept by the control plane over HTTP. */
import { isRetryableStatus } from "@tx-agent-kit/application/control-plane/worker";
import { JournalError, type RunJournal } from "@tx-agent-kit/sdk";
import { Effect, Schedule } from "effect";
import type { ControlPlaneClient, WorkerClientError } from "./client";

const isTransient = ({ status, undecodable }: WorkerClientError): boolean => !undecodable && isRetryableStatus(status);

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
    once(Effect.retry(call, { schedule: Schedule.exponential(`${retryBaseMs} millis`), times: 6, while: isTransient }));
  return {
    ...lease,
    open: ask(client.openRun(lease)),
    startStep: (step) => ask(client.startStep({ ...lease, ...step })),
    finishStep: (step) => ask(client.finishStep({ ...lease, ...step })),
    stopStep: (step) => once(client.stopStep({ ...lease, ...step })),
    askWait: (wait) => ask(client.askWait({ ...lease, wait })),
    leave: (because) => ask(client.leaveRun({ ...lease, because })),
    finish: (result) => ask(client.finishRun({ ...lease, ...result })),
  };
};
