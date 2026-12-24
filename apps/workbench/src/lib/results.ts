import { Cause, Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command } from "effect/ui";
import type { WorkbenchApiError } from "@wb/lib/errors";

/** What a query has loaded, or `otherwise` while it has not. */
export const loadedOr = <A, E, B>(result: AsyncResult.AsyncResult<A, E>, otherwise: B): A | B =>
  result._tag === "Success" ? result.value : otherwise;

/** What a query last loaded, also when reading it again has failed since; null while it has loaded nothing. */
export const lastLoaded = <A, E>(result: AsyncResult.AsyncResult<A, E>): A | null => Option.getOrNull(AsyncResult.value(result));

/** The same as a result, for who has to know when it was read or that it never was. */
export const lastRead = <A, E>(result: AsyncResult.AsyncResult<A, E>): AsyncResult.AsyncResult<A, E> =>
  AsyncResult.isFailure(result) ? Option.getOrElse(result.previousSuccess, () => result) : result;

/** Why a query could not be loaded, in words; null when it could, or has not been yet. */
export const whyNotLoaded = <A>(result: AsyncResult.AsyncResult<A, WorkbenchApiError>): string | null =>
  AsyncResult.isFailure(result) ? Option.match(Cause.findErrorOption(result.cause), { onNone: () => Cause.pretty(result.cause), onSome: ({ message }) => message }) : null;

/** How a page hears that a command ended: what each success says is given per command, and why one failed is said the same way for all. */
export const answeredBy =
  <Failed>(failed: (why: string) => Failed) =>
  <A, Done>(done: (result: A) => Done) =>
    Command.match({ onSuccess: done, onFailure: ({ message }: WorkbenchApiError) => failed(message) });
