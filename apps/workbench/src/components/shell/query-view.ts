import { Cause } from "effect";
import { AsyncResult } from "effect/reactivity";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Alert, AlertDescription, AlertTitle } from "@wb/components/ui/alert";
import { Button } from "@wb/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@wb/components/ui/empty";
import { Skeleton } from "@wb/components/ui/skeleton";
import { formatWorkbenchError, type WorkbenchApiError } from "@wb/domain/errors";
import { Icon } from "@wb/lib/icon";
import { AlertCircleIcon, RefreshCcwIcon } from "@wb/lib/icons";

export function QueryView<A, E extends WorkbenchApiError | Error | { readonly message?: string } | string, Msg, R = never>(
  h: Html.H<Msg>,
  result: AsyncResult.AsyncResult<A, E> | undefined,
  opts: {
    readonly isEmpty?: (value: A) => boolean;
    readonly emptyTitle?: string;
    readonly emptyDescription?: string;
    readonly errorTitle?: string;
    readonly onRetry?: Msg;
    readonly render: (value: A, waiting: boolean) => View.Content<Msg, R>;
  },
): View.Content<Msg, R> {
  if (!result || AsyncResult.isInitial(result)) {
    return h.div.class("space-y-3 py-3").children(
      Skeleton(h, { class: "h-7 w-52" }),
      Skeleton(h, { class: "h-24 w-full rounded-xl" }),
      Skeleton(h, { class: "h-40 w-full rounded-xl" }),
    );
  }
  if (AsyncResult.isFailure(result)) {
    const { onRetry } = opts;
    const errOpt = Cause.findErrorOption(result.cause);
    const msg = errOpt._tag === "Some" ? formatWorkbenchError(errOpt.value) : Cause.pretty(result.cause);
    return Alert(h, { variant: "destructive" }).children(
      Icon(h, AlertCircleIcon),
      AlertTitle(h).children(opts.errorTitle ?? "Failed to load data"),
      AlertDescription(h).children(
        h.div.class("flex flex-wrap items-center justify-between gap-2").children(
          h.span.children(msg),
          onRetry
            ? Button(h, { variant: "outline", size: "xs" })
                .on("click", () => onRetry)
                .children(Icon(h, RefreshCcwIcon, { class: "size-3" }), "Retry")
            : null,
        ),
      ),
    );
  }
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
