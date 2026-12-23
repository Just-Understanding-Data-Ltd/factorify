import { Schema } from "effect";

export class WorkbenchApiError extends Schema.TaggedError<WorkbenchApiError>()(
  "WorkbenchApiError",
  {
    status: Schema.Number,
    message: Schema.String,
    path: Schema.String,
  },
) {}
