import { describe, expect, it, vi } from "vitest";
import { parseCronExpression } from "@factorify/application/control-plane/schemas";
import { ownZone, zoneChoices, zonesFor } from "./time-zones";

const zonesOf = (own: string, chosen = own) => zoneChoices(own, chosen).map(({ value }) => value);

describe("the time zones to choose from", () => {
  it("begin with the reader's own and UTC, and hold every other once", () => {
    const zones = zonesOf("Europe/London");
    expect(zones.slice(0, 3)).toEqual(["Europe/London", "UTC", "Africa/Abidjan"]);
    expect(new Set(zones).size).toBe(zones.length);
    expect(zones.length).toBeGreaterThan(400);
    expect(zonesOf("UTC").slice(0, 2)).toEqual(["UTC", "Africa/Abidjan"]);
  });

  it("are called by the names that cities have now, all of which the control plane knows", () => {
    const zones = zonesOf("UTC");
    expect(zones).toEqual(expect.arrayContaining(["Asia/Kolkata", "Europe/Kyiv", "Asia/Ho_Chi_Minh", "America/Argentina/Buenos_Aires"]));
    expect(zones.filter((zone) => ["Asia/Calcutta", "Europe/Kiev", "Asia/Saigon"].includes(zone))).toEqual([]);
    expect(zones.filter((zone) => !parseCronExpression("0 7 * * *", zone).ok)).toEqual([]);
  });

  it("are found by their city, their region and what their time is called, the likeliest first", () => {
    const all = zoneChoices("Europe/London", "Europe/London");
    const found = (typed: string) => zonesFor(all, typed).map(({ city }) => city);
    expect(found("")).toHaveLength(all.length);
    expect(found(" New ").slice(0, 2)).toEqual(["New York", "New Salem"]);
    expect(found("york")[0]).toBe("New York");
    // The towns of Indiana come after what India calls its time.
    expect(found("india").slice(0, 3)).toEqual(["Colombo", "Kolkata", "Indianapolis"]);
    expect(found("india")).toContain("Knox");
    expect(found("central european")).toEqual(expect.arrayContaining(["Berlin", "Madrid", "Paris"]));
    expect(found("buenos argentina")).toEqual(["Buenos Aires"]);
    expect(found("são paulo")).toEqual(["Sao Paulo"]);
    expect(found("nowhere")).toEqual([]);
  });

  it("are found by the names that are used in code, and by those that cities had before", () => {
    const found = (typed: string) => zonesFor(zoneChoices("UTC", "UTC"), typed).map(({ value }) => value);
    expect(found("America/New_York")).toEqual(["America/New_York"]);
    expect(found("Asia/Calcutta")).toEqual(["Asia/Kolkata"]);
    expect(["kiev", "saigon", "utc"].map((typed) => found(typed)[0])).toEqual(["Europe/Kyiv", "Asia/Ho_Chi_Minh", "UTC"]);
  });

  // The control plane knows more than a browser lists, and a schedule may have one that nobody knows.
  it("hold the one that was chosen, whatever it is", () => {
    expect(zonesOf("UTC", "US/Pacific").slice(0, 3)).toEqual(["UTC", "US/Pacific", "Africa/Abidjan"]);
    expect(zoneChoices("UTC", "Mars/Base")[1]).toMatchObject({ value: "Mars/Base", known: "" });
  });

  it("know the reader's own by its name of now", () => {
    vi.stubEnv("TZ", "Asia/Calcutta");
    expect(ownZone()).toBe("Asia/Kolkata");
    vi.stubEnv("TZ", "Etc/UTC");
    expect(ownZone()).toBe("UTC");
  });
});
