import { Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command } from "effect/ui";
import type { WorkbenchApiError } from "@wb/domain/errors";
import { RefreshTagsCommand } from "./commands";
import type { REFRESH_SCOPES } from "./tags";

/** What a query has loaded, or `otherwise` while it has not. */
export const loadedOr = <A, E, B>(result: AsyncResult.AsyncResult<A, E>, otherwise: B): A | B =>
  result._tag === "Success" ? result.value : otherwise;

/** What a query last loaded, also when reading it again has failed since; null while it has loaded nothing. */
export const lastLoaded = <A, E>(result: AsyncResult.AsyncResult<A, E>): A | null => Option.getOrNull(AsyncResult.value(result));

/** How a page hears that a command ended: what each success says is given per command, and why one failed is said the same way for all. */
export const answeredBy =
  <Failed>(failed: (why: string) => Failed) =>
  <A, Done>(done: (result: A) => Done) =>
    Command.match({ onSuccess: done, onFailure: ({ message }: WorkbenchApiError) => failed(message) });

export const refresh = (scope: (typeof REFRESH_SCOPES)[number]) => RefreshTagsCommand.make({ scope }).pipe(Command.asNoop);
