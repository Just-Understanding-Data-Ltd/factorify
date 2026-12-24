import { describe, expect, it } from "vitest";
import { minutesAgo, openTestDb, run } from "@factorify/testing/testing";
import { makeAlerts } from "./alerts";
import { alerts } from "./schema";
import { createAlertsFactory } from "./testing";

const setup = () => {
  const { db } = openTestDb(alerts);
  return { db, service: makeAlerts(db) };
};

const andon = {
  dedupeKey: "andon:default:timeout",
  kind: "dlq_threshold",
  severity: "critical",
  title: "Andon cord pulled",
  detail: "3 consecutive identical failures",
  fromAddress: "alerts@example.test",
  cooldownMinutes: 30,
};

describe("alerts", () => {
  it("raises one alert per dedupe key within the cooldown, and again once it has passed", async () => {
    const { db, service } = setup();
    const first = await run(service.raiseDeduped(andon));
    expect(first.inserted).toBe(true);
    expect(first.id).toMatch(/^alt_/);
    expect(await run(service.raiseDeduped(andon))).toEqual({ inserted: false, id: null });
    expect((await run(service.raiseDeduped({ ...andon, dedupeKey: "andon:other:timeout" }))).inserted).toBe(true);

    // An alert raised before the cooldown window no longer suppresses a new one.
    db.update(alerts).set({ created_at: minutesAgo(31) }).run();
    expect((await run(service.raiseDeduped(andon))).inserted).toBe(true);

    const raised = await run(service.list());
    expect(raised).toHaveLength(3);
    expect(raised[0]).toMatchObject({
      dedupe_key: andon.dedupeKey,
      kind: "dlq_threshold",
      severity: "critical",
      title: "Andon cord pulled",
      detail: "3 consecutive identical failures",
      from_address: "alerts@example.test",
      acknowledged: 0,
    });
  });

  it("raises one again when the last was dated by a clock that was ahead, which would silence it until then", async () => {
    const { db, service } = setup();
    db.insert(alerts).values(createAlertsFactory({ id: "alt_ahead", dedupe_key: andon.dedupeKey, created_at: minutesAgo(-24 * 60) })).run();
    expect((await run(service.raiseDeduped(andon))).inserted).toBe(true);
    expect((await run(service.raiseDeduped(andon))).inserted).toBe(false);
  });

  it("lists the 100 most recent alerts, newest first", async () => {
    const { db, service } = setup();
    for (let i = 0; i < 102; i += 1) {
      db.insert(alerts).values(createAlertsFactory({ id: `alt_${i}`, created_at: minutesAgo(200 - i) })).run();
    }
    const listed = await run(service.list());
    expect(listed).toHaveLength(100);
    expect(listed[0]?.id).toBe("alt_101");
    expect(listed.at(-1)?.id).toBe("alt_2");
  });

  it("lists an open alert before the acknowledged ones, however many are newer", async () => {
    const { db, service } = setup();
    db.insert(alerts).values(createAlertsFactory({ id: "alt_open", created_at: minutesAgo(500) })).run();
    for (let i = 0; i < 100; i += 1) {
      db.insert(alerts).values(createAlertsFactory({ id: `alt_${i}`, acknowledged: 1, created_at: minutesAgo(200 - i) })).run();
    }
    const listed = await run(service.list());
    expect(listed.slice(0, 2).map(({ id }) => id)).toEqual(["alt_open", "alt_99"]);
  });

  // @spec INV-WF-116
  it("puts what waits for a person before what they are only told, and keeps what each is about", async () => {
    const { db, service } = setup();
    const { id: waits } = await run(service.raiseDeduped({ ...andon, factoryId: "films", runId: "look-1" }));
    db.update(alerts).set({ created_at: minutesAgo(60) }).run();
    const { id: told } = await run(service.raiseDeduped({ ...andon, dedupeKey: "fixed", title: "Fixed and started again", factoryId: "films", needsYou: false }));
    await run(service.raiseDeduped({ ...andon, dedupeKey: "elsewhere", factoryId: "other", needsYou: false }));
    expect((await run(service.list({ factoryId: "films" }))).map(({ id, factory_id, run_id, needs_you }) => [id, factory_id, run_id, needs_you])).toEqual([
      [waits, "films", "look-1", 1],
      [told, "films", null, 0],
    ]);
    expect((await run(service.list())).map(({ id }) => id)[0]).toBe(waits);
    expect(await run(service.countWaiting())).toBe(1);
    // Once they have seen it, it is one of many, by when it came.
    await run(service.acknowledge(waits ?? ""));
    expect((await run(service.list({ factoryId: "films" }))).map(({ id }) => id)).toEqual([told, waits]);
  });

  it("acknowledges all that are open at once, and says how many", async () => {
    const { service } = setup();
    for (const dedupeKey of ["one", "two", "three"]) await run(service.raiseDeduped({ ...andon, dedupeKey }));
    const [first] = await run(service.list());
    await run(service.acknowledge(first?.id ?? ""));
    expect(await run(service.acknowledgeAll())).toBe(2);
    expect((await run(service.list())).every(({ acknowledged }) => acknowledged === 1)).toBe(true);
    expect(await run(service.acknowledgeAll())).toBe(0);
  });

  it("acknowledges an alert, and reports an unknown id", async () => {
    const { db, service } = setup();
    db.insert(alerts).values(createAlertsFactory({ id: "alt_a", acknowledged: 0 })).run();
    db.insert(alerts).values(createAlertsFactory({ id: "alt_b", acknowledged: 0 })).run();
    expect(await run(service.acknowledge("alt_a"))).toBe(true);
    expect(await run(service.acknowledge("missing"))).toBe(false);
    expect(Object.fromEntries((await run(service.list())).map((a) => [a.id, a.acknowledged]))).toEqual({ alt_a: 1, alt_b: 0 });
  });
});
