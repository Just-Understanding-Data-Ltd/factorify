import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Schema } from "effect";
import { expect, it } from "vitest";
import { exceptionsOf } from "./loopholes";
import { ALLOWED_EFFECT_APIS, EXCEPTIONS, OFF_EFFECT_DIAGNOSTICS, OFF_LINT_RULES } from "./pinned";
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
    ["factorify/no-raw-sql", 2],
    ["factorify/no-overloads", 2],
    ["factorify/no-type-predicate", 2],
  ]);
  expect(OFF_LINT_RULES).toHaveLength(4);
  expect(OFF_EFFECT_DIAGNOSTICS).toHaveLength(5);
  expect(ALLOWED_EFFECT_APIS.allowedExperimentalApis).toHaveLength(4);
  expect(ALLOWED_EFFECT_APIS.allowedUnstableApis).toHaveLength(8);
  for (const [rule, most] of EXCEPTIONS) {
    expect(exceptionsOf(rules[rule]).length, `${rule} lists fewer exceptions: lower its number in pinned.ts and here`).toBe(most);
  }
});

it.each(["factorify/no-overloads", "factorify/no-type-predicate"])("lists for %s only what still needs it", (rule) => {
  const needed = stillNeeded(rule);
  for (const entry of exceptionsOf(rules[rule])) {
    expect(needed.has(entry), `${entry} no longer needs its exception: remove it from .oxlintrc.json`).toBe(true);
  }
});

it("lists for factorify/no-raw-sql only modules that still hold hand-written SQL", () => {
  for (const path of exceptionsOf(rules["factorify/no-raw-sql"])) {
    const file = resolve(root, path);
    expect(existsSync(file), `${path} no longer exists: remove it from .oxlintrc.json`).toBe(true);
    const literals = readFileSync(file, "utf8").match(/`[^`]*`|"[^"\n]*"|'[^'\n]*'/g) ?? [];
    const hasSql = literals.some((literal) => SQL_STATEMENT.test(literal.slice(1, -1)));
    expect(hasSql, `${path} holds no SQL any more: remove it from .oxlintrc.json`).toBe(true);
  }
});

it("allows only the changeable parts of Effect that are still used", () => {
  const config = JSON.stringify({
    name: "@effect/language-service",
    diagnosticSeverity: { experimentalApiUsage: "error", unstableApiUsage: "error" },
  });
  const { stdout } = spawnSync(
    join(root, "node_modules/.bin/effect-tsgo"),
    ["diagnostics", "--project", "tsconfig.json", "--format", "text", "--severity", "error", "--lspconfig", config],
    { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 },
  );
  const used = (rule: string) => [...stdout.matchAll(new RegExp(`effect\\(${rule}\\): \`([^\`]+)\``, "g"))].flatMap((match) => match[1] ?? []);
  for (const [rule, allowed] of [
    ["experimentalApiUsage", ALLOWED_EFFECT_APIS.allowedExperimentalApis],
    ["unstableApiUsage", ALLOWED_EFFECT_APIS.allowedUnstableApis],
  ] as const) {
    const apis = used(rule);
    for (const entry of allowed) {
      const needed = apis.some((api) => api === entry || api.startsWith(`${entry}#`) || api.startsWith(`${entry}/`));
      expect(needed, `${entry} is no longer used: remove it from tsconfig.json and pinned.ts`).toBe(true);
    }
  }
}, 90_000);
