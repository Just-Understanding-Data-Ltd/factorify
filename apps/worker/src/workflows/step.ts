import {
  fromCause,
  observe,
  run,
  withDatabaseEnv,
  type DomainError,
  type EdgeEnv,
  type PlatformEnv,
  type TraceCarrier,
} from "@tx-agent-kit/runtime";
import type { WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import type { Effect } from "effect";

export interface RunStepOptions {
  readonly span?: string;
  readonly trace?: TraceCarrier | null;
  readonly nonRetryableCodes?: readonly DomainError["code"][];
}

/**
 * Shared Cloudflare Workflow step runner with scoped database bindings,
 * optional W3C trace propagation, structured failure logging, and
 * NonRetryableError mapping for permanent domain errors.
 */
export const runStep = <A extends Rpc.Serializable<A>, E>(
  step: WorkflowStep,
  platformEnv: PlatformEnv,
  name: string,
  program: (env: EdgeEnv) => Effect.Effect<A, E>,
  options: RunStepOptions = {},
): Promise<A> =>
  step.do(name, async () => {
    try {
      return await withDatabaseEnv(platformEnv, (env) => {
        const effect = program(env);
        return run(
          options.span
            ? observe(effect, options.span, env, options.trace)
            : effect,
        );
      });
    } catch (error) {
      if (error instanceof NonRetryableError) throw error;
      const domain = fromCause(error);
      console.error("Workflow step failed", {
        step: name,
        ...(options.span ? { span: options.span } : {}),
        code: domain.code,
      });
      if (options.nonRetryableCodes?.includes(domain.code)) {
        throw new NonRetryableError(domain.message);
      }
      throw error;
    }
  });
