import { describe, expect, it } from "vitest";
import { hashRunConfig } from "./run-config";

describe("run config hash", () => {
  it("gives the same settings the same hash whatever order their keys came in", () => {
    const h1 = hashRunConfig({
      model: "claude-cli:sonnet",
      temperature: 0.7,
      rubric: { id: "v2", passThreshold: 85 },
    });
    const h2 = hashRunConfig({
      rubric: { passThreshold: 85, id: "v2" },
      temperature: 0.7,
      model: "claude-cli:sonnet",
    });
    const hChanged = hashRunConfig({
      model: "claude-cli:sonnet",
      temperature: 0.5,
      rubric: { id: "v2", passThreshold: 85 },
    });
    expect(h1).toBe(h2);
    expect(h1).not.toBe(hChanged);
  });
});
