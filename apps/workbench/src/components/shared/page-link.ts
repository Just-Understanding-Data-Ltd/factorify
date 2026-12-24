import type { Html } from "effect/ui/html";
import { plainClick, WorkbenchRoute, type WorkbenchRouteValue } from "@wb/lib/routes";

/** Words that lead to another page. */
export const PageLink = <Msg>(h: Html.H<Msg>, route: WorkbenchRouteValue, onGo: (route: WorkbenchRouteValue) => Msg) =>
  h.a
    .attr("href", WorkbenchRoute.print(route))
    .class("rounded-sm underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring")
    .on("click", plainClick(onGo(route)), { preventDefault: true });
