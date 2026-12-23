import type { Html } from "effect/ui/html";
import { WorkbenchRoute } from "@wb/lib/routes";
import { type ClassOption, cn } from "@wb/lib/utils";

/** A link to a run, inside the page. A click with a key held is left to the browser, which opens it in a new tab. */
export const RunLink = <Msg>(h: Html.H<Msg>, opts: ClassOption & { readonly runId: string; readonly onOpen: Msg }) =>
  h.a
    .attr("href", WorkbenchRoute.print(WorkbenchRoute.WorkflowDetail({ params: { runId: opts.runId }, search: {} })))
    .class(cn("rounded-sm underline-offset-4 outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50", opts.class))
    .on("click", ({ alt, button, ctrl, meta, shift }) => (button !== 0 || alt || ctrl || meta || shift ? undefined : opts.onOpen), { preventDefault: true });
