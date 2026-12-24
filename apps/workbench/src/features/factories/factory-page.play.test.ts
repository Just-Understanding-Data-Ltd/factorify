/** Who stops a factory on its page, with the workbench as it runs. */
import { Effect } from "effect";
import { expect, it, vi } from "vitest";
import { DOUBLE_CLICK } from "../../lib/double-click";
import { button, inWorkbench } from "../../testing";
import { factoryRow } from "../../testing/fixtures";

const stopped = { by: "operator", reason: "", at: "2026-12-24T09:00:00.000Z", changed: null, trialRunId: null } as const;

/** Answers with one factory, which can be stopped and started, and gives what was asked of it. Nothing else can be read. */
const stubFactory = () => {
  const asked: Array<string> = [];
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    const { pathname } = new URL(url, "http://workbench");
    if (init?.method === "POST") {
      asked.push(pathname);
      return Promise.resolve(Response.json({ ok: true, factoryId: "articles", stopped }));
    }
    return Promise.resolve(pathname === "/v1/factories" ? Response.json({ factories: [factoryRow("articles", { stopped: asked.at(-1)?.endsWith("/stop") ? stopped : null })], rubrics: [] }) : Response.json({ error: "Restarting" }, { status: 503 }));
  });
  return asked;
};

// Start takes the place of Stop, and the second click let the factory run again.
it("stays stopped after a double click", () => {
  const asked = stubFactory();
  return inWorkbench("/factories/articles", (play) =>
    Effect.gen(function* () {
      yield* play.click(button("Stop the factory"));
      yield* play.expect(button(/^(Stop|Start) the factory/)).toBeDisabled();
      yield* Effect.sleep(DOUBLE_CLICK);
      yield* play.expect(button("Start the factory")).toBeDisabled(false);
      expect(asked).toEqual(["/v1/factories/articles/stop"]);
    }),
    DOUBLE_CLICK,
  );
});
