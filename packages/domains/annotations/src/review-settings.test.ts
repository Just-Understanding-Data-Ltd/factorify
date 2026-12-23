import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { DEFAULT_REVIEW_SETTINGS } from "@factorify/sdk/protocol";
import { openTestDb, run } from "@factorify/testing/testing";
import { applyVerticalReviewSettings, makeReviewSettings } from "./review-settings";
import { reviewSettings } from "./schema";

const setup = () => {
  const { db } = openTestDb(reviewSettings);
  const stored = () => db.select().from(reviewSettings).where(eq(reviewSettings.factory_id, "fac")).get();
  const vertical = (settings: Parameters<typeof applyVerticalReviewSettings>[1]["settings"], at = "t1") =>
    applyVerticalReviewSettings(db, { factoryId: "fac", settings, at });
  return { db, service: makeReviewSettings(db), stored, vertical };
};

const tagged = (...quickTags: ReadonlyArray<string>) => ({ ...DEFAULT_REVIEW_SETTINGS, quickTags });

describe("review settings", () => {
  it("are the defaults until somebody saves others", async () => {
    const { service } = setup();
    expect(await run(service.get("fac"))).toEqual(DEFAULT_REVIEW_SETTINGS);
    const changed = { mode: "blind-comparison", quickTags: ["hands"], autoPlay: false, autoAdvance: false } as const;
    await run(service.save("fac", changed));
    expect(await run(service.get("fac"))).toEqual(changed);
  });

  it("follow the vertical's until a person changes them, and Reset goes back to the vertical's", async () => {
    const { service, stored, vertical } = setup();
    vertical({ quickTags: ["v1"] });
    expect(await run(service.get("fac"))).toEqual(tagged("v1"));
    vertical({ quickTags: ["v2"], autoPlay: false });
    expect(await run(service.get("fac"))).toEqual({ ...tagged("v2"), autoPlay: false });

    await run(service.save("fac", tagged("mine")));
    vertical({ quickTags: ["v3"] }, "t3");
    expect(await run(service.get("fac"))).toEqual(tagged("mine"));

    expect(await run(service.reset("fac"))).toEqual(tagged("v3"));
    expect(await run(service.get("fac"))).toEqual(tagged("v3"));
    vertical(undefined, "t4");
    expect(await run(service.get("fac"))).toEqual(DEFAULT_REVIEW_SETTINGS);
    expect(stored()?.updated_at).toBe("t4");
  });

  it("follow the vertical's in every setting that a person has not changed", async () => {
    const { service, vertical } = setup();
    vertical({ quickTags: ["v1"] });
    await run(service.save("fac", tagged("mine")));
    vertical({ quickTags: ["v2"], mode: "blind-comparison" });
    expect(await run(service.get("fac"))).toEqual({ ...tagged("mine"), mode: "blind-comparison" });

    await run(service.save("fac", { ...tagged("mine"), autoPlay: false, mode: "single" }));
    vertical({ quickTags: ["v3"], mode: "blind-comparison", autoAdvance: false });
    expect(await run(service.get("fac"))).toEqual({ quickTags: ["mine"], autoPlay: false, mode: "single", autoAdvance: false });
  });

  it("reads what an older version stored, and falls back to the defaults when it cannot", async () => {
    const { db, service } = setup();
    const store = (json: string) =>
      db
        .insert(reviewSettings)
        .values({ factory_id: "fac", config_json: json, updated_at: "t" })
        .onConflictDoUpdate({ target: reviewSettings.factory_id, set: { config_json: json } })
        .run();
    store('{"id":"view:fac:default","presetName":"mine","viewerPanels":["primary-output"],"quickTags":["old"],"autoPlay":true,"autoAdvance":false}');
    expect(await run(service.get("fac"))).toEqual({ mode: "single", quickTags: ["old"], autoPlay: true, autoAdvance: false });
    store('{"quickTags":1}');
    expect(await run(service.get("fac"))).toEqual(DEFAULT_REVIEW_SETTINGS);
  });

  it("forget what a person saved when Reset has no vertical's to go back to", async () => {
    const { service, stored } = setup();
    await run(service.save("fac", tagged("mine")));
    expect(await run(service.reset("fac"))).toEqual(DEFAULT_REVIEW_SETTINGS);
    expect(stored()).toBeUndefined();
  });
});
