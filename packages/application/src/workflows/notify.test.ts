import { Effect } from "effect";
import { expect, it } from "vitest";
import { mergeFactorifyConfig } from "@factorify/config";
import { run } from "@factorify/testing/testing";
import { acknowledgeAlert, acknowledgeAllAlerts, listAlerts } from "../features/studio/use-cases";
import { fixedConfigStore, openUseCaseTestDeps } from "../platform/testing";
import type { AlertNotifier } from "../platform/adapters";
import { notify } from "./notify";

const addresses = { fromAddress: "factory@example.test", toAddress: "me@example.test" };
const config = mergeFactorifyConfig({ alerts: { ...addresses, dedupeCooldownMinutes: 30, andonConsecutiveFailures: 3 } });

const setup = () =>
  openUseCaseTestDeps(fixedConfigStore(config)).pipe(
    Effect.map(({ deps, events }) => {
      const emailed: Array<string> = [];
      const notifier: AlertNotifier = { sendAlert: ({ title, toAddress }) => Effect.sync(() => void emailed.push(`${title} to ${toAddress}`)) };
      return { deps: { ...deps, notifier }, events, emailed };
    }),
  );

const fixed = { factoryId: "films", runId: "look-1", kind: "supervisor_fixed", title: "Fixed", detail: "Numbers stay together.", needsYou: false };
const stuck = { ...fixed, kind: "supervisor_stuck", title: "The pass mark is too low", needsYou: true };

// @spec INV-WF-116
it("lists everything, and emails and rings for what waits for a person only", () => run(Effect.gen(function* () {
  const { deps, events, emailed } = yield* setup();
  expect(yield* notify(deps, fixed)).toBe(true);
  expect(yield* notify(deps, stuck)).toBe(true);
  expect(emailed).toEqual(["The pass mark is too low to me@example.test"]);
  const { alerts } = yield* listAlerts.run(deps, { factoryId: "films" });
  expect(alerts.map(({ title, needs_you, run_id, severity }) => [title, needs_you, run_id, severity])).toEqual([["The pass mark is too low", 1, "look-1", "warning"], ["Fixed", 0, "look-1", "info"]]);
  expect(events.filter(({ type }) => type === "notification.raised")).toHaveLength(2);
})));

it("tells the same thing once in a while when asked to", () => run(Effect.gen(function* () {
  const { deps, emailed } = yield* setup();
  const once = { key: "signed-out:films", minutes: 60 };
  expect(yield* notify(deps, { ...stuck, once })).toBe(true);
  expect(yield* notify(deps, { ...stuck, once })).toBe(false);
  expect(emailed).toHaveLength(1);
  // Without a key each one counts.
  expect(yield* notify(deps, fixed)).toBe(true);
  expect(yield* notify(deps, fixed)).toBe(true);
})));

it("says to open pages when one or all were seen", () => run(Effect.gen(function* () {
  const { deps, events } = yield* setup();
  yield* notify(deps, fixed);
  yield* notify(deps, stuck);
  yield* notify(deps, stuck);
  const [first] = (yield* listAlerts.run(deps, {})).alerts;
  yield* acknowledgeAlert.run(deps, { alertId: first?.id ?? "" });
  expect(yield* acknowledgeAllAlerts.run(deps, {})).toEqual({ ok: true, acknowledged: 2 });
  expect(yield* acknowledgeAllAlerts.run(deps, {})).toEqual({ ok: true, acknowledged: 0 });
  expect(events.filter(({ type }) => type === "notification.read")).toHaveLength(2);
})));
