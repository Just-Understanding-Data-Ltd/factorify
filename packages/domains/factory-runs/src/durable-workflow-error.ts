import { Data } from "effect";

export class DurableWorkflowError extends Data.TaggedError("DurableWorkflowError")<{
  readonly code: "bad_request" | "not_found" | "conflict" | "payload_too_large" | "db_error";
  readonly message: string;
}> {}
