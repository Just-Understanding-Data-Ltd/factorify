import type { Html } from "effect/ui/html";
import { runHref } from "@wb/lib/routes";
import { type ClassOption, cn } from "@wb/lib/utils";

/** A link to a run. */
export const RunLink = <Msg>(h: Html.H<Msg>, opts: ClassOption & { readonly runId: string }) =>
  h.a
    .attr("href", runHref(opts.runId))
    .class(cn("rounded-sm underline-offset-4 outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50", opts.class));
