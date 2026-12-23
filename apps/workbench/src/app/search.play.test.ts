/** The search fields of the list pages, with the workbench as it runs: what they show is what the address says. */
import { Effect } from "effect";
import { Router } from "effect/ui";
import { HtmlLocator } from "effect/ui/html/testing";
import { afterEach, expect, it, vi } from "vitest";
import { WorkbenchRoute } from "../lib/routes";
import { inWorkbench, stubControlPlane } from "../testing";

afterEach(() => vi.unstubAllGlobals());

const pages = [
  { path: "/workflows", link: "Workflows", field: HtmlLocator.placeholder("Search Run ID, title, or step...") },
  { path: "/queue", link: "Queue", field: HtmlLocator.placeholder("Filter by Run ID, title, or step...") },
  { path: "/annotations", link: "Annotations", field: HtmlLocator.label("Search notes, tags, fields and runs...") },
];

it.each(pages)("$path keeps a space that ends what is typed, and follows a link to the page", ({ path, link, field }) => {
  stubControlPlane([]);
  return inWorkbench(`${path}?q=tide`, (play) =>
    Effect.gen(function* () {
      yield* play.expect(field).toHaveValue("tide");
      yield* play.type(field, "draft ");
      yield* play.expect(field).toHaveValue("draft ");
      expect(yield* Router.currentRoute(WorkbenchRoute)).toMatchObject({ search: { q: "draft " } });
      yield* play.click(HtmlLocator.role("link", { name: link }));
      yield* play.expect(field).toHaveValue("");
    }),
  );
});
