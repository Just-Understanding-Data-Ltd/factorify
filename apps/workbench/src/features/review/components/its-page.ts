/** Drawing a page that a vertical brings, or the standard one when there is none or it can't be shown. */
import { Cause } from "effect";
import type { Component, View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Alert, AlertDescription, AlertTitle } from "@wb/components/ui/alert";
import { Skeleton } from "@wb/components/ui/skeleton";
import type { ChosenPage, VerticalPage } from "@wb/features/review/review-pages";

export const loading = <M>(h: Html.H<M>) =>
  h.div.class("grid gap-4 lg:grid-cols-[minmax(0,1fr)_360px]").attr("aria-busy", "true").children(Skeleton(h, { class: "h-96 rounded-xl" }), Skeleton(h, { class: "h-64 rounded-xl" }));

export const notice = <M>(h: Html.H<M>, title: string, why: string, todo: View.Input<M> = null) =>
  Alert(h).children(AlertTitle(h).children(title), AlertDescription(h).children(why), todo === null ? null : h.div.class("pt-1.5").children(todo));

export const onItsPage = <M>(
  h: Html.H<M>,
  { page, problem }: ChosenPage,
  draw: {
    readonly own: (page: VerticalPage, fallback: (result: Component.Lazy.Result) => View.Content<M>) => View.Content<M>;
    readonly standard: () => View.Content<M>;
  },
): View.Content<M> => {
  // By its key it is still the same page when a notice comes to stand above it. Without one it began anew, with nothing filled in.
  const standard = (why: string | null) => h.div.key("page").class("space-y-4").children(why !== null && notice(h, "This is the standard review page", why), draw.standard());
  if (page === null) return standard(problem);
  return draw.own(page, (result) =>
    result._tag === "Initial"
      ? loading(h)
      : standard(`${page.file} can't be shown: ${Cause.prettyErrors(result.cause).map(({ message }) => message).join("; ")}. If the workbench was just built again, reload this window.`),
  );
};
