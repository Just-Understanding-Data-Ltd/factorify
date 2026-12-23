import { AsyncResult } from "effect/reactivity";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Alert, AlertDescription, AlertTitle } from "@wb/components/ui/alert";
import { Button } from "@wb/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@wb/components/ui/empty";
import { Skeleton } from "@wb/components/ui/skeleton";
import type { WorkbenchApiError } from "@wb/lib/errors";
import { Icon } from "@wb/lib/icon";
import { AlertCircleIcon, RefreshCcwIcon } from "@wb/lib/icons";
import { whyNotLoaded } from "@wb/lib/results";

/** Why something could not be loaded, and the way to try again. */
export const LoadProblem = <Msg>(h: Html.H<Msg>, { onRetry, title, why }: { readonly title?: string | undefined; readonly why: string | null; readonly onRetry?: Msg | undefined }) =>
  Alert(h, { variant: "destructive" }).children(
    Icon(h, AlertCircleIcon),
    AlertTitle(h).children(title ?? "Failed to load data"),
    AlertDescription(h).children(
      h.div.class("flex flex-wrap items-center justify-between gap-2").children(
        h.span.children(why),
        onRetry
          ? Button(h, { variant: "outline", size: "xs" })
              .on("click", () => onRetry)
              .children(Icon(h, RefreshCcwIcon, { class: "size-3" }), "Retry")
          : null,
      ),
    ),
  );

export function QueryView<A, Msg, R = never>(
  h: Html.H<Msg>,
  result: AsyncResult.AsyncResult<A, WorkbenchApiError>,
  opts: {
    readonly isEmpty?: (value: A) => boolean;
    readonly emptyTitle?: string;
    readonly emptyDescription?: string;
    readonly errorTitle?: string;
    readonly onRetry?: Msg;
    readonly render: (value: A, waiting: boolean) => View.Content<Msg, R>;
  },
): View.Content<Msg, R> {
  if (AsyncResult.isInitial(result)) {
    return h.div.class("space-y-3 py-3").children(
      Skeleton(h, { class: "h-7 w-52" }),
      Skeleton(h, { class: "h-24 w-full rounded-xl" }),
      Skeleton(h, { class: "h-40 w-full rounded-xl" }),
    );
  }
  if (AsyncResult.isFailure(result)) return LoadProblem(h, { title: opts.errorTitle, why: whyNotLoaded(result), onRetry: opts.onRetry });
  if (opts.isEmpty?.(result.value)) {
    return Empty(h, { class: "border border-border/60 py-10" }).children(
      EmptyHeader(h).children(
        EmptyTitle(h).children(opts.emptyTitle ?? "Nothing here yet"),
        opts.emptyDescription ? EmptyDescription(h).children(opts.emptyDescription) : null,
      ),
    );
  }
  return opts.render(result.value, result.waiting);
}
