import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../../../..");
const config = JSON.parse(readFileSync(resolve(root, ".oxlintrc.json"), "utf8"));

const STRICT_RULES = {
  "typescript/consistent-type-assertions": ["error", { assertionStyle: "never" }],
  "typescript/no-non-null-assertion": "error",
  "typescript/no-explicit-any": "error",
};

// The override that switches the assertion rules off for files not yet converted to proofs.
const legacyOverride = config.overrides.find(
  (override: { rules?: Record<string, string> }) =>
    override.rules?.["typescript/consistent-type-assertions"] === "off",
);
const legacy: ReadonlyArray<string> = legacyOverride?.files ?? [];

it("enforces the type-assertion rules everywhere else", () => {
  for (const [rule, setting] of Object.entries(STRICT_RULES)) {
    expect(config.rules[rule], `${rule} must stay on in .oxlintrc.json`).toEqual(setting);
  }
});

// The legacy list may only shrink: a file that no longer asserts, or was deleted, must leave it,
// so nothing new can hide behind the exemption.
it("lists only files that still exist and still need the exemption", () => {
  expect(legacy.length).toBeGreaterThan(0);
  for (const path of legacy) {
    expect(existsSync(resolve(root, path)), `${path} no longer exists: remove it from the legacy list`).toBe(true);
  }
  const dir = mkdtempSync(join(tmpdir(), "type-assertions-legacy-"));
  try {
    const strictConfig = join(dir, "strict.json");
    writeFileSync(strictConfig, JSON.stringify({ rules: STRICT_RULES }));
    const result = spawnSync(resolve(root, "node_modules/.bin/oxlint"), ["-c", strictConfig, "-f", "unix", ...legacy], {
      cwd: root,
      encoding: "utf8",
    });
    const flagged = new Set(result.stdout.split("\n").map((line) => line.split(":")[0]));
    for (const path of legacy) {
      expect(flagged.has(path), `${path} has no type assertions left: remove it from the legacy list`).toBe(true);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
