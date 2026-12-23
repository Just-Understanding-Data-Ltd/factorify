import { reviewProps } from "@factorify/sdk/testing";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Dialog, DialogEvents, ToggleGroup, ToggleGroupEvents } from "effect/ui/kit";
import { Locator } from "effect/ui/testing";
import { describe, it } from "vitest";
import { openRun, runHref } from "../../lib/routes";
import type { QueueRow, RunsPageData } from "../../lib/types";
import { anyAnswer, button, choice, link } from "../../testing";
import { armRow, banditsData, busy, factoryRow, runRow } from "../../testing/fixtures";
import { PushRunCommand } from "../queues/queries";
import { StartRun, StartRunEvents } from "./start-run";

const { label, role } = HtmlLocator;
const { and, attr, inside, tag, text } = Locator;

const factories = [
  factoryRow("retired", { name: "Retired" }),
  factoryRow("articles", { name: "Articles", workflow_name: "article", workflow_version: 1 }),
  factoryRow("clips", { name: "Clips", workflow_name: "clip", workflow_version: 1 }),
];
const queue = (id: string, over: Partial<QueueRow> = {}): QueueRow => ({
  id, kind: "intake", status: "active", min_concurrency: 1, max_concurrency: 4, cwnd: 4, ssthresh: 8, rtt_ewma_ms: null, consecutive_failures: 0, last_failure_sig: null,
  updated_at: "2026-12-21T07:00:00Z", spend_cap_millicents: null, healthy_streak: 0, shrunk_at: null, last_signal: null, running: 0, adapting: false, limit: 4, ...over,
});
const arms = banditsData([
  armRow({ id: "arm_dry", factory_id: "articles", slug: "dry-humour" }),
  armRow({ id: "arm_old", factory_id: "articles", slug: "old-style", status: "retired" }),
  armRow({ id: "arm_cut", factory_id: "clips", slug: "fast-cut" }),
]);
const listing = (...runs: RunsPageData["runs"]): RunsPageData => ({ runs, nextCursor: null, hasMore: false, totalCount: runs.length });

const opened = () =>
  HtmlScene.start(StartRun, { factoryId: "articles" })
    .loaded("factories", factories)
    .loaded("arms", arms)
    .loaded("queues", [queue("default"), queue("films", { status: "paused" }), queue("gpu", { kind: "resource" })]);
/** The form of a factory whose last run was in another queue than the usual one, and was given this. */
const open = () =>
  opened()
    .loaded("last", listing(runRow({ id: "run_7", title: "Tides", queue_id: "films" })))
    .loaded("given", reviewProps({ run: { input: { topic: "The sea", words: 120, urgent: true } } }));

const push = (title: string, input: object, more: { readonly armId?: string; readonly queueId?: string; readonly factoryId?: string } = {}) =>
  PushRunCommand.make({ queueId: "films", factoryId: "articles", items: [{ title, payloadJson: JSON.stringify(input) }], ...more }).pipe(anyAnswer);
const start = button("Start the run");
const JSON_BOX = label("What it is given, as JSON");
/** The switch between fields and JSON when somebody presses it, which a scene does not run. */
const turnedTo = (way: "fields" | "json") => [ToggleGroup, "How to write what it is given", ToggleGroupEvents.Toggled({ value: [way] })] as const;

describe("starting a run by hand", () => {
  it("gives it what the last run of its factory was given, but for what is changed or emptied", () => {
    open()
      .expect(text('The last run, "Tides", was given this. Change what should be different.')).toExist()
      .type(label("Title"), "Moons").type(label("Topic"), "The moon").type(label("Words"), "")
      .submit(label("Title"))
      .expectExact(push("Moons", { topic: "The moon", urgent: true }));
  });

  it("lets Factorify choose the variant unless one of the factory's is picked, and takes any queue for runs", () => {
    open()
      .expect(choice("arm_dry")).toHaveText(/^Let Factorify choose\s*dry-humour$/)
      .expect(choice("films")).toHaveText(/^default\s*films \(paused\)$/)
      .change(choice("arm_dry"), "arm_dry").change(choice("films"), "default").type(label("Title"), "Moons")
      .submit(label("Title"))
      .expectExact(push("Moons", { topic: "The sea", words: 120, urgent: true }, { armId: "arm_dry", queueId: "default" }));
  });

  it("goes to the run once there is one", () => {
    // What makes a click on it, and Enter in a field, send the form.
    open().expect(start).toHaveAttribute("type", "submit");
    open().type(label("Title"), "Moons").submit(label("Title")).expect(start).toBeDisabled()
      .resolve(PushRunCommand, { ok: true, enqueued: ["run_9"], skippedDuplicates: 0, duplicateRunIds: [] })
      .expectExact(openRun("run_9")).emitted(StartRunEvents.Closed());
  });

  it("says when there is such a run already, and leads to it", () => {
    open().type(label("Title"), "Tides").submit(label("Title"))
      .resolve(PushRunCommand, { ok: true, enqueued: [], skippedDuplicates: 1, duplicateRunIds: ["run_7"] })
      .expect(role("alert")).toHaveText(/There is a run with this title and input already/)
      .expect(link("Open it")).toHaveAttribute("href", runHref("run_7"))
      .type(label("Title"), "Tides again").expect(role("alert")).toBeAbsent().expect(start).toBeDisabled(false);
  });

  it("says why none was started, and keeps what was typed", () => {
    open().type(label("Title"), "Moons").submit(label("Title")).fail(PushRunCommand, busy)
      .expect(role("alert")).toHaveText(/Busy/)
      .submit(label("Title")).expectHas(push("Moons", { topic: "The sea", words: 120, urgent: true }));
  });

  it("asks for each value, also for two that are called the same or as the form's own title is", () => {
    const given = { title: "The sea", max_words: 120, maxWords: 90 };
    opened().loaded("last", listing(runRow({ queue_id: "films" }))).loaded("given", reviewProps({ run: { input: given } }))
      .expect(label("Title")).toHaveCount(2).expect(label("Max words")).toHaveCount(2)
      .type(inside(HtmlLocator.role("dialog"), and(tag("input"), attr("placeholder", "What this run makes"))), "Moons").submit(attr("placeholder", "What this run makes"))
      .expectExact(push("Moons", given));
  });

  it("can't be done without a title, or with a value that can't be read", () => {
    open().expect(start).toBeDisabled().type(label("Title"), " ").expect(start).toBeDisabled().submit(label("Title")).expectNone();
    open().type(label("Title"), "Moons").expect(start).toBeDisabled(false)
      .type(label("Words"), "many").expect(text("Not a number")).toExist().expect(start).toBeDisabled().submit(label("Title")).expectNone();
  });

  it("takes the input as JSON too, and nothing that was typed is lost on the way", () => {
    const written = () => open().type(label("Title"), "Moons").type(label("Topic"), "The moon").childEmit(...turnedTo("json"));
    written().type(JSON_BOX, '{ "topic": "Craters", "deep": [1] }').childEmit(...turnedTo("fields"))
      .expect(label("Topic")).toExist().expect(label("Words")).toBeAbsent()
      .submit(label("Title")).expectExact(push("Moons", { topic: "Craters", deep: [1] }));
    written().submit(label("Title")).expectExact(push("Moons", { topic: "The moon", words: 120, urgent: true }));
    written().type(JSON_BOX, "[1]").expect(text('This is not a JSON object, such as {"topic": "Tides"}')).toExist().expect(start).toBeDisabled()
      .childEmit(...turnedTo("fields")).expect(JSON_BOX).toHaveValue("[1]").expect(label("Topic")).toBeAbsent();
  });

  it("asks for JSON where there is no run to go by, or none that can be read", () => {
    opened().loaded("last", listing()).expect(text("This factory has no run yet to copy from. Write the values that its workflow reads, or leave this empty.")).toExist()
      .type(label("Title"), "Moons").submit(label("Title")).expectExact(push("Moons", {}, { queueId: "default" }));
    opened().loadFailed("last", busy).expect(JSON_BOX).toExist();
    opened().loaded("last", listing(runRow())).loadFailed("given", busy).expect(JSON_BOX).toExist();
  });

  it("waits for what the last run was given, and asks again for another factory", () => {
    opened().keepPending("last").type(label("Title"), "Moons").expect(start).toBeDisabled();
    open().type(label("Title"), "Moons").type(label("Topic"), "The moon").change(choice("arm_dry"), "arm_dry")
      .expect(choice("retired")).toBeAbsent()
      .change(choice("clips"), "clips")
      .loaded("last", listing(runRow({ id: "run_8", title: "Waves", queue_id: "default" }))).loaded("given", reviewProps({ run: { input: { still: "wave.png" } } }))
      .expect(label("Topic")).toBeAbsent().expect(choice("arm_cut")).toExist()
      .submit(label("Title")).expectExact(push("Moons", { still: "wave.png" }, { factoryId: "clips", queueId: "default" }));
  });

  it("is left with its button, or with Escape", () => {
    open().click(button("Cancel")).emitted(StartRunEvents.Closed());
    open().childEmit(Dialog, DialogEvents.RequestedClose({ reason: "escape-key" })).emitted(StartRunEvents.Closed());
  });
});
