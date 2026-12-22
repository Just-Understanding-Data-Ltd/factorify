import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Schema } from "effect";
import { expect, it } from "vitest";
import { exceptionsOf } from "./loopholes";
import { EXCEPTIONS, OFF_EFFECT_DIAGNOSTICS, OFF_LINT_RULES } from "./pinned";
import { SQL_STATEMENT } from "./rules/no-raw-sql.mjs";

const root = resolve(import.meta.dirname, "../../..");
const { rules } = Schema.decodeSync(Schema.fromJsonString(Schema.Struct({ rules: Schema.Record(Schema.String, Schema.Json) })))(
  readFileSync(join(root, ".oxlintrc.json"), "utf8"),
);

/** The entries of a rule's list that the rule would report without it, as `path#name`. */
const stillNeeded = (rule: string): ReadonlySet<string> => {
  const listed = exceptionsOf(rules[rule]);
  const dir = mkdtempSync(join(tmpdir(), "exceptions-"));
  try {
    const config = join(dir, "strict.json");
    writeFileSync(config, JSON.stringify({ jsPlugins: [join(import.meta.dirname, "plugin.mjs")], rules: { [rule]: "error" } }));
    const files = [...new Set(listed.map((entry) => entry.split("#")[0] ?? entry))];
    const { stdout } = spawnSync(join(root, "node_modules/.bin/oxlint"), ["-c", config, "-f", "unix", ...files], { cwd: root, encoding: "utf8" });
    const reported = stdout.split("\n").flatMap((line) => /^(.+?):(\d+):\d+: /.exec(line)?.slice(1, 3).join(":") ?? []);
    return new Set(
      reported.flatMap((place) => {
        const [path = "", line = ""] = place.split(":");
        const text = readFileSync(resolve(root, path), "utf8").split("\n")[Number(line) - 1] ?? "";
        const name = /(?:function|const)\s+(\w+)/.exec(text)?.[1];
        return listed.filter((entry) => resolve(root, path) === resolve(root, entry.split("#")[0] ?? "") && entry.endsWith(`#${name}`));
      }),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

// Each list may only shrink. These numbers and pinned.ts go down with it, never up.
it("allows no more exceptions than were reviewed", () => {
  expect([...EXCEPTIONS]).toEqual([
    ["agent-kit/no-raw-sql", 7],
    ["agent-kit/no-overloads", 2],
    ["agent-kit/no-type-predicate", 1],
  ]);
  expect(OFF_LINT_RULES).toHaveLength(4);
  expect(OFF_EFFECT_DIAGNOSTICS).toHaveLength(5);
  for (const [rule, most] of EXCEPTIONS) {
    expect(exceptionsOf(rules[rule]).length, `${rule} lists fewer exceptions: lower its number in pinned.ts and here`).toBe(most);
  }
});

it.each(["agent-kit/no-overloads", "agent-kit/no-type-predicate"])("lists for %s only what still needs it", (rule) => {
  const needed = stillNeeded(rule);
  for (const entry of exceptionsOf(rules[rule])) {
    expect(needed.has(entry), `${entry} no longer needs its exception: remove it from .oxlintrc.json`).toBe(true);
  }
});

it("lists for agent-kit/no-raw-sql only modules that still hold hand-written SQL", () => {
  for (const path of exceptionsOf(rules["agent-kit/no-raw-sql"])) {
    const file = resolve(root, path);
    expect(existsSync(file), `${path} no longer exists: remove it from .oxlintrc.json`).toBe(true);
    const literals = readFileSync(file, "utf8").match(/`[^`]*`|"[^"\n]*"|'[^'\n]*'/g) ?? [];
    const hasSql = literals.some((literal) => SQL_STATEMENT.test(literal.slice(1, -1)));
    expect(hasSql, `${path} holds no SQL any more: remove it from .oxlintrc.json`).toBe(true);
  }
});
