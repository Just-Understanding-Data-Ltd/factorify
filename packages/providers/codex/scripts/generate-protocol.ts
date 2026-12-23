/**
 * Writes src/generated: what this provider uses of the protocol types that the installed Codex makes
 * of itself. Codex makes hundreds of files, so only the ones reached from the lists below are kept.
 * Run it with `pnpm --filter @factorify/provider-codex generate:protocol` after a Codex update: what
 * no longer fits shows up in `pnpm type-check`.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";

/** The two lists of every message there is, cut down to the ones used here. */
const MESSAGES = {
  ClientRequest: [
    "initialize",
    "account/login/start",
    "account/rateLimits/read",
    "model/list",
    "thread/start",
    "thread/resume",
    "thread/fork",
    "turn/start",
    "turn/interrupt",
  ],
  ServerNotification: [
    "error",
    "item/started",
    "item/completed",
    "item/agentMessage/delta",
    "item/reasoning/summaryTextDelta",
    "thread/tokenUsage/updated",
    "turn/completed",
  ],
};
/** What neither list names: the notice that Codex wants of us, and its answers. */
const OTHERS = [
  "ClientNotification",
  "v2/GetAccountRateLimitsResponse",
  "v2/ModelListResponse",
  "v2/ThreadStartResponse",
  "v2/ThreadResumeResponse",
  "v2/ThreadForkResponse",
  "v2/TurnStartResponse",
];

const IMPORT = /^import type \{ (\w+) \} from "(\..+)";$/gm;

/** A union of messages without the ones that are not used. Undefined when one that is used is not there. */
const onlyUsed = (text: string, methods: ReadonlyArray<string>): string | undefined => {
  const members = methods.map((method) => new RegExp(`\\{ "method": "${method}",[^{}]*\\}`).exec(text)?.[0]);
  const name = /export type (\w+) =/.exec(text)?.[1];
  if (name === undefined || members.includes(undefined)) return undefined;
  const union = members.join(" |\n  ");
  const imports = [...text.matchAll(IMPORT)].flatMap(([line, type]) => (new RegExp(`\\b${type}\\b`).test(union) ? [line] : []));
  return `// GENERATED CODE! DO NOT MODIFY BY HAND!\n\n${imports.join("\n")}\n\nexport type ${name} =\n  ${union};\n`;
};

const home = mkdtempSync(join(tmpdir(), "factorify-codex-types-"));
try {
  // A home of its own: making types needs nothing of the user's.
  const codex = (...args: ReadonlyArray<string>) =>
    execFileSync(process.argv[2] ?? "codex", args, { encoding: "utf8", env: { PATH: process.env["PATH"], HOME: home, CODEX_HOME: home } });
  const all = join(home, "types");
  codex("app-server", "generate-ts", "--out", all);

  const kept = new Map<string, string>();
  const missing: Array<string> = [];
  const keep = (name: string, text: string) => {
    if (kept.has(name)) return;
    // Some lists of names end in "or anything else", which hides the names from TypeScript. What reads them expects others too.
    const named = text.replaceAll(" | string | { [key: string]: unknown }", "");
    // JSON has no undefined, which the "?" would let in.
    kept.set(name, named.replaceAll("[key in string]?:", "[key in string]:").replaceAll("| null | null", "| null").replaceAll(/[ \t]+$/gm, ""));
    for (const [, , path] of named.matchAll(IMPORT)) {
      const next = normalize(join(dirname(name), path ?? ""));
      keep(next, readFileSync(join(all, `${next}.ts`), "utf8"));
    }
  };
  for (const [name, methods] of Object.entries(MESSAGES)) {
    const text = onlyUsed(readFileSync(join(all, `${name}.ts`), "utf8"), methods);
    if (text === undefined) missing.push(`${name} no longer has every one of: ${methods.join(", ")}`);
    else keep(name, text);
  }
  for (const name of OTHERS) keep(name, readFileSync(join(all, `${name}.ts`), "utf8"));

  if (missing.length > 0) {
    console.error(missing.join("\n"));
    process.exitCode = 1;
  } else {
    const out = join(import.meta.dirname, "../src/generated");
    rmSync(out, { recursive: true, force: true });
    for (const [name, text] of kept) {
      mkdirSync(dirname(join(out, name)), { recursive: true });
      writeFileSync(join(out, `${name}.ts`), text);
    }
    const version = codex("--version").trim();
    writeFileSync(join(out, "VERSION"), `${version}\n`);
    console.log(`${kept.size} files from ${version}`);
  }
} finally {
  rmSync(home, { recursive: true, force: true });
}
