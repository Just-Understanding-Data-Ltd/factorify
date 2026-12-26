import { describe, expect, it } from "vitest";
import {
  addProviderToConfigToml,
  defaultFactorifyConfig,
  pacingOf,
  readFactorifyConfigToml,
  removeProviderFromConfigToml,
  renderDocumentedConfigToml,
  reserveOf,
  setProviderReserveInConfigToml,
} from "./index";

const read = (...lines: ReadonlyArray<string>) => readFactorifyConfigToml(lines.join("\n"));

describe("the [[providers]] of config.toml", () => {
  it("each keep back what they say, and the others what [provider_pacing] says", () => {
    const { config, warnings } = read("[provider_pacing]", "reserve_floor_pct = 10", "[[providers]]", 'id = "claude"', "reserve_floor_pct = 20", "[[providers]]", 'id = "agy"', "reserve_floor_pct = 0", "[[providers]]", 'id = "codex"');
    expect(warnings).toEqual([]);
    expect(config.providers).toEqual([{ id: "claude", reserveFloorPct: 20 }, { id: "agy", reserveFloorPct: 0 }, { id: "codex", reserveFloorPct: null }]);
    const told = ["claude", "agy", "codex", "pi"].map((id) => reserveOf(config, id));
    expect(told).toEqual([
      { floorPct: 20, isOwn: true, isKept: false },
      { floorPct: 0, isOwn: true, isKept: false },
      { floorPct: 10, isOwn: false, isKept: false },
      { floorPct: 10, isOwn: false, isKept: false },
    ]);
    expect(["claude", "pi"].map(pacingOf(config).reserveFloorOf)).toEqual([20, 10]);
    expect(reserveOf({ ...config, providerPacing: { ...config.providerPacing, enabled: true } }, "claude").isKept).toBe(true);
  });

  it("go by what can be used, and say what cannot", () => {
    const { config, warnings } = read("[[providers]]", 'id = "claude"', "reserve_floor_pct = 120", "[[providers]]", 'id = "codex"', 'reserve_floor_pct = "much"', "[[providers]]", "reserve_floor_pct = 5", "[[providers]]", 'id = "claude"', "reserve_floor_pct = 30");
    expect(config.providers).toEqual([{ id: "codex", reserveFloorPct: null }, { id: "claude", reserveFloorPct: 30 }]);
    expect(warnings.map(({ line, message }) => `${line}: ${message}`)).toEqual([
      "3: providers.reserve_floor_pct cannot be 120, so 95 is used.",
      '6: providers.reserve_floor_pct must be a number, not "much", so what [provider_pacing] says is used.',
      '7: This [[providers]] does nothing without id = "...".',
      '10: providers.id = "claude" is there already, further up. Only this block counts.',
    ]);
  });

  it("are written out as they were read", () => {
    const config = { ...defaultFactorifyConfig, providers: [{ id: "claude", reserveFloorPct: 20 }, { id: "codex", reserveFloorPct: null }] };
    expect(readFactorifyConfigToml(renderDocumentedConfigToml(config))).toMatchObject({ config, warnings: [] });
  });
});

describe("a provider's block in a config.toml that is there", () => {
  const mine = ["# my notes", "[[providers]] # the big one", 'id = "claude"', "reserve_floor_pct = 20   # weekly", "", "[[queues]]", 'id = "default"', ""].join("\n");

  it("is added when the provider is registered, says that it goes by the shared reserve, and is added once", () => {
    const { toml, config, warnings } = addProviderToConfigToml(mine, "gateway");
    expect(toml.startsWith(mine.trimEnd())).toBe(true);
    expect(toml).toMatch(/\n\[\[providers\]\]\nid = "gateway"\n# reserve_floor_pct = .*\n$/);
    expect(config.providers).toEqual([{ id: "claude", reserveFloorPct: 20 }, { id: "gateway", reserveFloorPct: null }]);
    expect(warnings).toEqual([]);
    expect(addProviderToConfigToml(toml, "gateway").toml).toBe(toml);
    expect(addProviderToConfigToml(mine, "claude").toml).toBe(mine);
  });

  it("changes only on the line of its reserve", () => {
    expect(setProviderReserveInConfigToml(mine, "claude", 35).toml).toBe(mine.replace("= 20 ", "= 35 "));
    const windows = mine.replaceAll("\n", "\r\n");
    expect(setProviderReserveInConfigToml(windows, "claude", 35).toml).toBe(windows.replace("= 20 ", "= 35 "));
  });

  it("gets a reserve of its own, and gives it up again", () => {
    const added = addProviderToConfigToml(mine, "gateway").toml;
    const set = setProviderReserveInConfigToml(added, "gateway", 40);
    expect(set.toml).toMatch(/\nid = "gateway"\nreserve_floor_pct = 40\n$/);
    expect(set.config.providers.at(-1)).toEqual({ id: "gateway", reserveFloorPct: 40 });
    expect(setProviderReserveInConfigToml(set.toml, "gateway", null).toml).toBe(added);
    expect(setProviderReserveInConfigToml(added, "gateway", null).toml).toBe(added);
  });

  it("is made for a provider that has none, unless there is nothing to say", () => {
    expect(setProviderReserveInConfigToml("", "codex", 12).config.providers).toEqual([{ id: "codex", reserveFloorPct: 12 }]);
    expect(setProviderReserveInConfigToml(mine, "codex", null).toml).toBe(mine);
  });

  it("goes with the provider, and leaves the rest", () => {
    const added = addProviderToConfigToml(mine, "gateway").toml;
    expect(removeProviderFromConfigToml(added, "gateway").toml).toBe(mine);
    expect(removeProviderFromConfigToml(mine, "claude").toml).toBe('# my notes\n[[queues]]\nid = "default"\n');
    expect(removeProviderFromConfigToml(mine, "codex").toml).toBe(mine);
  });
});
