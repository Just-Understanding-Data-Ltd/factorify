/** A page that somebody left while it was sending something, and came back to: the answer to that never reaches it. */
import { Effect } from "effect";
import { Router } from "effect/ui";
import { HtmlLocator } from "effect/ui/html/testing";
import { expect, it, vi } from "vitest";
import { WorkbenchRoute } from "../lib/routes";
import { button, inWorkbench } from "../testing";
import { armRow, banditsData, factoryRow, frozenRun } from "../testing/fixtures";

const { label, role } = HtmlLocator;
const suites = [{ ...frozenRun.suite, caseCount: 1, runCount: 0, lastWinnerArmId: null }];
const at = "2026-12-21T07:00:00.000Z";
const webhook = {
  id: "wh-1", name: "Site posts", factoryId: "articles", queueId: "default", armId: "auto", secretHint: "whse", signatureHeader: "x-factorify-signature", idempotencyHeader: "x-delivery-id", filterRules: [], payloadMap: [],
  enabled: true, totalDeliveries: 0, matchedDeliveries: 0, lastDeliveryAt: null, ingestPath: "/v1/webhooks/wh-1/ingest", createdAt: at, updatedAt: at, obstacle: null,
};
const answers: Readonly<Record<string, object>> = {
  "/v1/factories": { factories: [factoryRow("articles", { workflow_name: "article", workflow_version: 1 })], rubrics: [] },
  "/v1/runs": { runs: [], totalCount: 0, hasMore: false, nextCursor: null },
  "/v1/schedules": { schedules: [], presets: [] },
  "/v1/webhooks": { triggers: [webhook] },
  "/v1/bandits": banditsData([armRow()]),
  "/v1/benchmarks": { suites },
  "/v1/providers": { providers: [] },
};

/** Has everything answered that is read, and nothing that is sent. Gives what was sent. */
const stubReads = () => {
  const sent: Array<string> = [];
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    const { pathname } = new URL(url, "http://workbench");
    if (init?.method !== "POST") return Promise.resolve(Response.json(answers[pathname] ?? { ok: true }));
    sent.push(pathname);
    return Effect.runPromise(Effect.never);
  });
  return sent;
};

const { Bandits, Benchmarks, Queue, Schedules } = WorkbenchRoute;
const forms = [
  { name: "runs from a CSV", page: Queue({ search: {} }), opens: [button("Start runs from a CSV")], field: label("Lines"), words: "title\nTides", sends: button("Start the runs") },
  { name: "a schedule", page: Schedules(), opens: [button("New schedule")], field: label("Name"), words: "Tides", sends: button("Create schedule") },
  { name: "a webhook", page: Schedules(), opens: [button("New webhook")], field: label("Name"), words: "Tides", sends: button("Create webhook") },
  { name: "a test of a webhook", page: Schedules(), opens: [button("Actions for Site posts"), role("menuitem", { name: "Send a test" })], field: label("What to send"), words: '{"title":"Tides"}', sends: button("Send") },
  { name: "an arm", page: Bandits({ search: {} }), opens: [button(/^Try other agents/)], field: label("Name of the new arm"), words: "tides", sends: button("Save as new arm") },
  { name: "a suite", page: Benchmarks({ search: {} }), opens: [button("New Suite")], field: label("Suite Name"), words: "Tides", sends: button("Create Suite") },
];

// Its dialog said "Saving..." for ever, and could not be closed.
it.each(forms)("the form for $name can be sent or closed again, and still has what was typed", ({ page, opens, field, words, sends }) => {
  const sent = stubReads();
  return inWorkbench("/annotations", (play) =>
    Effect.gen(function* () {
      const router = yield* Router.Router;
      const sendAndComeBack = Effect.gen(function* () {
        yield* play.click(sends);
        yield* router.back;
        yield* play.expect(field).toBeAbsent();
        yield* router.forward;
        yield* play.expect(field).toHaveValue(words);
      });
      yield* router.push(page);
      for (const step of opens) yield* play.click(step);
      yield* play.type(field, words);
      yield* sendAndComeBack;
      yield* sendAndComeBack;
      expect(sent).toHaveLength(2);
      yield* play.click(button("Cancel"));
      yield* play.expect(field).toBeAbsent();
    }),
  );
});
