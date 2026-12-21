import { QueryError } from "@tx-agent-kit/query";
import type { AppError } from "@tx-agent-kit/runtime/errors";
import { Schema } from "effect";
import { HttpApiClientError } from "effect/http-api";

export class UiError extends Schema.TaggedError<UiError>()("UiError", {
  code: Schema.String,
  message: Schema.String,
  field: Schema.optional(Schema.String),
}) {}

export type KnownClientError =
  | UiError
  | AppError
  | HttpApiClientError.HttpApiClientError
  | QueryError
  | Error
  | { readonly message: string; readonly code?: string | undefined };

const isUiError = Schema.is(UiError);
const isQueryError = Schema.is(QueryError);
const isHttpApiClientError = Schema.is(HttpApiClientError.HttpApiClientError);

export function formatErrorMessage(error: KnownClientError): string {
  if (isUiError(error) || isQueryError(error)) return error.message;
  if (isHttpApiClientError(error)) {
    const statusLabel =
      error.status !== undefined ? ` (HTTP ${error.status})` : "";
    return `Request failed${statusLabel}: ${error.kind}`;
  }
  if (error instanceof Error) {
    return error.message || "An unexpected error occurred.";
  }
  return error.message || "Unable to complete request.";
}
