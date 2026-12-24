import type { IncomingMessage, ServerResponse } from "node:http";

/** One HTTP request as every control-plane route handler sees it, with its body already read. */
export interface HttpCtx {
  /** `GET` for a HEAD as well, whose answer Node sends without its body. */
  readonly method: string;
  readonly pathname: string;
  readonly query: URLSearchParams;
  readonly bodyText: string;
  readonly authHeader: string | undefined;
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
}
