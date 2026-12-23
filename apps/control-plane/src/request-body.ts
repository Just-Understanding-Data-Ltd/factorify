import type { IncomingMessage } from "node:http";
import { Effect } from "effect";
import { type ControlPlaneError, refuse } from "@factorify/application/control-plane";

/**
 * After a refusal, how much of a body is read and thrown away, so that the client can finish sending
 * and read the answer instead of a reset connection. Past this the connection is cut: nobody honest
 * sends that much.
 */
const MAX_DISCARDED_BYTES = 64 * 1024 * 1024;

export const discardRest = (req: IncomingMessage): void => {
  let discarded = 0;
  req.on("data", (chunk: Buffer) => {
    discarded += chunk.byteLength;
    if (discarded > MAX_DISCARDED_BYTES) req.destroy();
  });
  // The client may hang up once it has read the answer.
  req.on("error", () => undefined);
  req.resume();
};

/**
 * Collect a request's body. One over `maxBytes` fails at once with `tooLarge`, and the rest is thrown
 * away. The HTTP parser knows where the body ends, so the remainder is never read as a next request.
 */
export const collectBody = (
  req: IncomingMessage,
  limit: { readonly maxBytes: number; readonly tooLarge: ControlPlaneError; readonly aborted: string },
): Effect.Effect<Buffer, ControlPlaneError> =>
  Effect.callback((resume) => {
    const chunks: Array<Buffer> = [];
    let total = 0;
    const keep = (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total <= limit.maxBytes) return void chunks.push(chunk);
      req.off("data", keep);
      chunks.length = 0;
      discardRest(req);
      resume(limit.tooLarge);
    };
    req.on("data", keep);
    // Only the first `resume` counts, so the end of an oversized body changes nothing.
    req.on("end", () => resume(Effect.succeed(Buffer.concat(chunks))));
    req.on("error", () => resume(refuse("bad_request", limit.aborted)));
  });
