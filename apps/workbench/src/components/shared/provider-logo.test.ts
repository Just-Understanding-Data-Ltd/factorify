import { PROVIDER_CATALOG } from "@factorify/provider-registry/catalog";
import { describe, expect, it } from "vitest";
import { PROVIDER_LOGOS } from "../../lib/provider-logos";
import { initialsOf } from "./provider-logo";

describe("the marks of the agents", () => {
  // T3 Code's makers let nobody else use its mark, so it is the only one that is written.
  it("are there for every agent but T3 Code", () => {
    expect(PROVIDER_CATALOG.map(({ id }) => id).filter((id) => PROVIDER_LOGOS[id] === undefined)).toEqual(["t3"]);
  });

  it("are the initials of the name where there is no drawing", () => {
    expect(["T3 Code", "Team Claude", "openrouter", "My fast-gateway 2", ""].map(initialsOf)).toEqual(["T3", "TC", "O", "MY", "?"]);
  });
});
