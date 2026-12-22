import type { IncomingMessage } from "node:http";
import { Effect } from "effect";
import { type ControlPlaneError, refuse } from "@tx-agent-kit/application/control-plane";

/**
 * Collect a request's body. One over `maxBytes` fails at once with `tooLarge`, and what still
 * arrives is thrown away up to `cutAfterBytes`. Until then the client can finish sending and read
 * the refusal instead of a reset connection. The HTTP parser knows where the body ends, so the
 * remainder is never read as a next request.
 */
export const collectBody = (
  req: IncomingMessage,
  limit: { readonly maxBytes: number; readonly cutAfterBytes: number; readonly tooLarge: ControlPlaneError; readonly aborted: string },
): Effect.Effect<Buffer, ControlPlaneError> =>
  Effect.callback((resume) => {
    const chunks: Array<Buffer> = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total <= limit.maxBytes) return void chunks.push(chunk);
      chunks.length = 0;
      if (total > limit.cutAfterBytes) req.destroy();
      resume(Effect.fail(limit.tooLarge));
    });
    // Only the first `resume` counts, so the end of an oversized body changes nothing.
    req.on("end", () => resume(Effect.succeed(Buffer.concat(chunks))));
    req.on("error", () => resume(refuse("bad_request", limit.aborted)));
  });
