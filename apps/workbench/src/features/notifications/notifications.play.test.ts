/** Who dismisses what they were told of, on each page that shows it, with the workbench as it runs. */
import { Effect } from "effect";
import { HtmlLocator } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { it, vi } from "vitest";
import { DOUBLE_CLICK } from "../../lib/double-click";
import { button, inWorkbench } from "../../testing";
import { factoryRow, notification } from "../../testing/fixtures";

const { attr, inside, text } = Locator;
const told = (id: string) => attr("data-notification", id);
const dismiss = (id: string) => button("Dismiss").pipe(inside(told(id)));

/** Answers with these notifications, and with a factory. Nothing else can be read, and from `refuses` on nothing can be dismissed. */
const stubAlerts = (...ids: ReadonlyArray<string>) => {
  const dismissed: Array<string> = [];
  let isRefusing = false;
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    const { pathname } = new URL(url, "http://workbench");
    if (init?.method === "POST" && !isRefusing) {
      const [, id] = /^\/v1\/alerts\/([^/]+)\/ack$/.exec(pathname) ?? [];
      dismissed.push(...(id === undefined ? ids : [id]));
      return Promise.resolve(Response.json({ ok: true, id, acknowledged: dismissed.length }));
    }
    if (pathname === "/v1/alerts") {
      const alerts = ids.map((id) => notification({ id, title: id, acknowledged: dismissed.includes(id) ? 1 : 0 }));
      return Promise.resolve(Response.json({ alerts: [...alerts.filter((one) => one.acknowledged === 0), ...alerts.filter((one) => one.acknowledged === 1)] }));
    }
    return Promise.resolve(pathname === "/v1/factories" ? Response.json({ factories: [factoryRow("articles", { name: "Articles" })], rubrics: [] }) : Response.json({ error: "Restarting" }, { status: 503 }));
  });
  return { refuses: () => void (isRefusing = true) };
};

const pages = [
  { url: "/notifications", title: "Notifications" },
  { url: "/dashboard", title: "Dashboard" },
  { url: "/factories/articles", title: "Articles" },
];

// The button that was pressed goes with what was dismissed, and the focus once went with it: the next Tab began at the top of the page.
it.each(pages)("goes on to the one beside it on $url, and to the title once none is left", ({ title, url }) => {
  stubAlerts("one", "two", "three");
  return inWorkbench(url, (play) =>
    Effect.gen(function* () {
      yield* play.click(dismiss("two"));
      yield* play.expect(dismiss("two")).toBeAbsent();
      yield* play.expect(told("three")).toBeFocused();
      yield* play.click(dismiss("three"));
      yield* play.expect(told("one")).toBeFocused();
      yield* play.click(dismiss("one"));
      yield* play.expect(HtmlLocator.role("heading", { name: title, level: 1 })).toBeFocused();
    }),
  );
});

// The one below takes its place, and the second click dismissed that as well, unread.
it.each(pages)("takes a double click on $url for one", ({ url }) => {
  stubAlerts("one", "two");
  return inWorkbench(url, (play) =>
    Effect.gen(function* () {
      yield* play.click(dismiss("one"));
      yield* play.expect(dismiss("one")).toHaveAttribute("aria-disabled", "true");
      yield* play.expect(dismiss("two")).toHaveAttribute("aria-disabled", "true");
      yield* Effect.sleep(DOUBLE_CLICK);
      yield* play.expect(dismiss("one")).toBeAbsent();
      yield* play.expect(dismiss("two")).toExist();
    }),
    DOUBLE_CLICK,
  );
});

it("goes on to the title once all are dismissed at once", () => {
  stubAlerts("one", "two");
  return inWorkbench("/notifications", (play) =>
    Effect.gen(function* () {
      yield* play.click(button("Dismiss all"));
      yield* play.expect(button("Dismiss all")).toBeAbsent();
      yield* play.expect(HtmlLocator.role("heading", { name: "Notifications" })).toBeFocused();
    }),
  );
});

it("stays on the button when that could not be done", () => {
  stubAlerts("one", "two").refuses();
  return inWorkbench("/notifications", (play) =>
    Effect.gen(function* () {
      yield* play.focus(dismiss("one"));
      yield* play.click(dismiss("one"));
      yield* play.expect(text("That did not work")).toExist();
      yield* play.expect(dismiss("one")).toBeFocused();
    }),
  );
});
