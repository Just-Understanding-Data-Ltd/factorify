import { Schema } from "effect";

export class WorkbenchApiError extends Schema.TaggedError<WorkbenchApiError>()(
  "WorkbenchApiError",
  {
    status: Schema.Number,
    message: Schema.String,
    path: Schema.String,
  },
) {}

export const formatWorkbenchError = (
  err: WorkbenchApiError | Error | { readonly message?: string } | string | null | undefined,
): string => {
  if (err && typeof err === "object" && typeof err.message === "string") {
    return err.message;
  }
  return String(err ?? "Unknown error");
};
