import type { IncomingMessage, ServerResponse } from "node:http";
import { sendJsonWithSecurity } from "./http-security";

/** One HTTP request as every control-plane route handler sees it, with its body already read. */
export interface HttpCtx {
  readonly method: string;
  readonly pathname: string;
  readonly query: URLSearchParams;
  readonly bodyText: string;
  readonly authHeader: string | undefined;
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
}

export const sendJson = sendJsonWithSecurity;
