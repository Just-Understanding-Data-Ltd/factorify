import { AsyncResult } from "effect/reactivity";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Alert, AlertDescription, AlertTitle } from "@wb/components/ui/alert";
import { Button } from "@wb/components/ui/button";
import { Empty } from "@wb/components/ui/empty";
import { Skeleton } from "@wb/components/ui/skeleton";
import type { WorkbenchApiError } from "@wb/lib/errors";
import { Icon } from "@wb/lib/icon";
import { AlertCircleIcon, RefreshCcwIcon } from "@wb/lib/icons";
import { lastRead, whyNotLoaded } from "@wb/lib/results";

/** Why something could not be loaded, and the way to try again. */
export const LoadProblem = <Msg>(h: Html.H<Msg>, { onRetry, title = "Failed to load data", why }: { readonly title?: string | undefined; readonly why: string; readonly onRetry: Msg }) =>
  Alert(h, { variant: "destructive" }).children(
    Icon(h, AlertCircleIcon),
    AlertTitle(h).children(title),
    AlertDescription(h).children(
      h.div.class("flex flex-wrap items-center justify-between gap-2").children(
        h.span.children(why),
        Button(h, { variant: "outline", size: "xs" })
          .on("click", () => onRetry)
          .children(Icon(h, RefreshCcwIcon, { class: "size-3" }), "Try again"),
      ),
    ),
  );

/** Beside what was loaded before, once it could not be loaded again. By its key, what it stands beside stays as it is. */
export const OutOfDate = <Msg>(h: Html.H<Msg>, { onRetry, why }: { readonly why: string; readonly onRetry: Msg }) =>
  LoadProblem(h, { title: "This may be out of date", why: `It could not be read again: ${why}`, onRetry }).key("out of date");

/** What a query has loaded. It stays while it cannot be loaded again, and that is said above it. */
export function QueryView<A, Msg, R = never>(
  h: Html.H<Msg>,
  result: AsyncResult.AsyncResult<A, WorkbenchApiError>,
  opts: {
    readonly isEmpty?: (value: A) => boolean;
    readonly emptyTitle?: string;
    readonly emptyDescription?: string;
    readonly errorTitle?: string;
    readonly onRetry: Msg;
    readonly render: (value: A) => View.Content<Msg, R>;
  },
): View.Content<Msg, R> {
  const { errorTitle: title, onRetry } = opts;
  const read = lastRead(result);
  const why = whyNotLoaded(result);
  if (!AsyncResult.isSuccess(read)) {
    return why === null
      ? h.div.class("space-y-3 py-3").children(
          Skeleton(h, { class: "h-7 w-52" }),
          Skeleton(h, { class: "h-24 w-full rounded-xl" }),
          Skeleton(h, { class: "h-40 w-full rounded-xl" }),
        )
      : LoadProblem(h, { title, why, onRetry });
  }
  return h.div.class("space-y-4").children(
    why === null ? null : OutOfDate(h, { why, onRetry }),
    opts.isEmpty?.(read.value) ? Empty(h, { title: opts.emptyTitle ?? "Nothing here yet", text: opts.emptyDescription }) : opts.render(read.value),
  );
}
