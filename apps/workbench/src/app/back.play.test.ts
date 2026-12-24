/** A page that somebody left while it was sending something, and came back to: the answer to that never reaches it. */
import { RunEntrySchema } from "@factorify/sdk/protocol";
import { reviewProps } from "@factorify/sdk/testing";
import { Effect, Schema } from "effect";
import { Router } from "effect/ui";
import { HtmlLocator } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { expect, it, vi } from "vitest";
import { WorkbenchRoute } from "../lib/routes";
import { button, choice, inWorkbench, stubControlPlane } from "../testing";
import { armRow, banditsData, entry, factoryRow, frozenRun, notification, runRow, workflowRunData } from "../testing/fixtures";

const { label, role } = HtmlLocator;
const suites = [{ ...frozenRun.suite, caseCount: 1, runCount: 0, lastWinnerArmId: null }];
const at = "2026-12-21T07:00:00.000Z";
const webhook = {
  id: "wh-1", name: "Site posts", factoryId: "articles", queueId: "default", armId: "auto", secretHint: "whse", signatureHeader: "x-factorify-signature", idempotencyHeader: "x-delivery-id", filterRules: [], payloadMap: [],
  enabled: true, totalDeliveries: 0, matchedDeliveries: 0, lastDeliveryAt: null, ingestPath: "/v1/webhooks/wh-1/ingest", createdAt: at, updatedAt: at, obstacle: null,
};
const { workflowRun, ...hierarchy } = workflowRunData([entry("draft", 1, 2)], { run: { status: "running" } });
const answers: Readonly<Record<string, object>> = {
  "/v1/factories": { factories: [factoryRow("articles", { workflow_name: "article", workflow_version: 1 })], rubrics: [] },
  "/v1/runs": { runs: [runRow()], totalCount: 1, hasMore: false, nextCursor: null },
  "/v1/schedules": { schedules: [], presets: [] },
  "/v1/webhooks": { triggers: [webhook] },
  "/v1/bandits": banditsData([armRow()]),
  "/v1/benchmarks": { suites },
  "/v1/providers": { providers: [] },
  "/v1/alerts": { alerts: [notification(), notification({ id: "alert-2" })] },
  "/v1/runs/run_1/hierarchy": hierarchy,
  "/v1/runs/run_1/entries": { entries: Schema.encodeSync(Schema.Array(RunEntrySchema))(workflowRun?.entries ?? []) },
  "/v1/runs/run_1/review": reviewProps({ run: { id: "run_1", factoryId: "articles", title: "Tides" } }),
};

/** Has everything answered that is read, and nothing that is sent. Gives what was sent. */
const stubReads = () => {
  const sent: Array<string> = [];
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    const { pathname } = new URL(url, "http://workbench");
    if ((init?.method ?? "GET") === "GET") return Promise.resolve(Response.json(answers[pathname] ?? { ok: true }));
    sent.push(pathname);
    return Effect.runPromise(Effect.never);
  });
  return sent;
};

const { AnnotateRun, Approvals, Bandits, Benchmarks, Factory, Notifications, Queue, Schedules, WorkflowDetail, Workflows } = WorkbenchRoute;
const params = { runId: "run_1" };
const forms = [
  { name: "runs from a CSV", page: Queue({ search: {} }), opens: [button("Start runs from a CSV")], field: label("Lines"), words: "title\nTides", sends: button("Start the runs") },
  { name: "a schedule", page: Schedules(), opens: [button("New schedule")], field: label("Name"), words: "Tides", sends: button("Create schedule") },
  { name: "a webhook", page: Schedules(), opens: [button("New webhook")], field: label("Name"), words: "Tides", sends: button("Create webhook") },
  { name: "a test of a webhook", page: Schedules(), opens: [button("Actions for Site posts"), role("menuitem", { name: "Send a test" })], field: label("What to send"), words: '{"title":"Tides"}', sends: button("Send") },
  { name: "an arm", page: Bandits({ search: {} }), opens: [button(/^Try other agents/)], field: label("Name of the new arm"), words: "tides", sends: button("Save as new arm") },
  { name: "a suite", page: Benchmarks({ search: {} }), opens: [button("New Suite")], field: label("Suite Name"), words: "Tides", sends: button("Create Suite") },
  { name: "a run", page: Workflows({ search: {} }), opens: [button("Start a run")], field: label("Title"), words: "Tides", sends: button("Start the run") },
  { name: "a signal", page: WorkflowDetail({ params, search: {} }), opens: [button("Send a signal")], field: label("Signal"), words: "go-on", sends: button("Send") },
  { name: "what the page of a run shows", page: WorkflowDetail({ params, search: {} }), opens: [button("Change what this page shows")], field: label("More to show at the top, from the input"), words: "Topic=payload.topic", sends: button("Save") },
  { name: "the settings of a review page", page: AnnotateRun({ params, search: {} }), opens: [button("Page settings")], field: label("Tags to add with one click"), words: "too long", sends: button("Save") },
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

const presses = [
  { name: "of a factory", page: Factory({ params: { factoryId: "articles" } }), press: button("Stop the factory") },
  { name: "of the approvals", page: Approvals(), press: button("Never wait for me") },
  { name: "of the notifications", page: Notifications(), press: button("Dismiss all") },
  { name: "of a review", page: AnnotateRun({ params, search: {} }), press: button(/^Approve/) },
];

it.each(presses)("the buttons $name can be pressed again", ({ page, press }) => {
  const sent = stubReads();
  return inWorkbench("/annotations", (play) =>
    Effect.gen(function* () {
      const router = yield* Router.Router;
      yield* router.push(page);
      yield* play.click(press);
      yield* router.back;
      yield* play.expect(press).toBeAbsent();
      yield* router.forward;
      yield* play.click(press);
      expect(sent).toHaveLength(2);
    }),
  );
});

const tides = { run: { id: "tides", title: "Tides", factoryId: "letters" } };
const moons = { run: { id: "moons", title: "Moons", factoryId: "letters" } };

it("whoever goes back to a review that they answered can go on from there", () => {
  stubControlPlane([tides, moons]);
  return inWorkbench("/annotate/tides", (play) =>
    Effect.gen(function* () {
      yield* play.click(button(/^Approve/));
      yield* play.expect(role("heading", { name: "Moons" })).toExist();
      yield* (yield* Router.Router).back;
      yield* play.expect(role("heading", { name: "Tides" })).toExist();
      yield* play.click(button(/^Skip/));
      yield* play.expect(role("heading", { name: "Moons" })).toExist();
    }),
  );
});

// The page was covered by a dialog that said "Opening..." for ever.
it("nothing covers a run that was compared with another by hand", () => {
  stubControlPlane([tides, { run: { ...moons.run, title: "Tides" } }]);
  return inWorkbench("/annotate/tides", (play) =>
    Effect.gen(function* () {
      yield* play.click(button("Compare with..."));
      yield* play.change(choice("moons"), "moons");
      yield* play.click(button("Compare"));
      yield* play.expect(role("region", { name: "A" })).toExist();
      yield* (yield* Router.Router).back;
      yield* play.expect(button(/^Approve/)).toExist();
      yield* play.expect(role("dialog")).toBeAbsent();
    }),
  );
});

// It went on loading for ever.
it("a run that was about to be compared can be judged, or compared after all", () => {
  const settings = { mode: "blind-comparison" } as const;
  stubControlPlane([{ ...tides, settings }, { run: { ...moons.run, title: "Tides" }, settings }]);
  const { fetch } = globalThis;
  let isSlow = true;
  let asked = 0;
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    if (!isSlow || init?.method !== "POST") return fetch(url, init);
    asked += 1;
    return Effect.runPromise(Effect.never);
  });
  return inWorkbench("/annotations", (play) =>
    Effect.gen(function* () {
      const router = yield* Router.Router;
      yield* router.push(AnnotateRun({ params: { runId: "tides" }, search: {} }));
      yield* play.expect(role("heading", { name: "Tides" })).toExist();
      expect(asked).toBe(1);
      yield* router.back;
      yield* play.expect(role("heading", { name: "Tides" })).toBeAbsent();
      isSlow = false;
      yield* router.forward;
      yield* play.expect(button(/^Approve/)).toExist();
      yield* play.expect(Locator.text("Another of this title is there now")).toExist();
      yield* play.click(button(/^Skip/));
      yield* play.expect(role("region", { name: "A" })).toExist();
    }),
  );
});
