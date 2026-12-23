/** Verticals loaded, changed and loaded again, each by a process of its own: a test runner loads modules in its own way. */
import { execFile } from "node:child_process";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { git, must, parseJson, tempDir, writeFiles } from "@factorify/testing/testing";
import { describe, expect, it } from "vitest";
import { whatDiffers } from "./factory-code";
import type { Reload } from "./testing";

const PROGRAM = fileURLToPath(new URL("./testing.ts", import.meta.url));
const REPO = fileURLToPath(new URL("../../../../", import.meta.url));

const film = ({ passMark = 80, body = "" } = {}) => `
import { Agent, defineFactory, definePlugin, Tool, workflow } from "@factorify/sdk";
import { Effect, Schema } from "effect";
import { said } from "../../lib/said";
${body}
export default definePlugin({
  id: "lab",
  factories: [
    defineFactory({
      id: "films",
      name: "Films",
      outputType: "text/markdown",
      workflow: workflow("films", { version: 1, input: Schema.Struct({}) }, () => Effect.succeed(said)),
      rubric: { passMark: ${passMark}, criteria: [] },
      arms: [],
      supervisor: {
        agent: Agent("keeper", { instanceId: "claude", tools: [Tool("count_films", { description: "Counts films", input: Schema.Struct({}), run: () => Effect.succeed("3") })] }),
        every: "30 minutes",
        prompt: "Captions are right.",
      },
    }),
  ],
});
`;
const saying = (text: string) => `import { word } from "./word";\nexport const said: string = \`${text} \${word}\`;\n`;

/** A person's own checkout: verticals in one folder of it, and code that they share in another. */
const checkout = ({ isGit = true, type = "module" } = {}) => {
  const root = tempDir();
  writeFiles(root, { "package.json": JSON.stringify({ type }), "factories/films/index.ts": film(), "lib/said.ts": saying("first"), "lib/word.ts": `export const word = "draft";\n` });
  mkdirSync(join(root, "node_modules/@factorify"), { recursive: true });
  symlinkSync(join(REPO, "packages/sdk"), join(root, "node_modules/@factorify/sdk"));
  symlinkSync(join(REPO, "node_modules/effect"), join(root, "node_modules/effect"));
  if (isGit) git(root, "init", "--quiet");
  return { root, verticals: join(root, "factories"), index: join(root, "factories/films/index.ts") };
};

/** Loads the verticals, and then makes each change and loads it. */
const reload = async (verticals: string, changes: Reload["changes"]) => {
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", PROGRAM, JSON.stringify({ verticals, changes } satisfies Reload)], { cwd: REPO });
  return parseJson(must(stdout.trimEnd().split("\n").at(-1), "its answer"));
};

describe("the code of a factory that is looked after", () => {
  // @spec INV-WF-111
  it.each(["module", "commonjs"])("is loaded again with all it imports from its checkout, while a run that began before keeps what it began with (%s)", async (type) => {
    const { root, verticals } = checkout({ type });
    const changes = [[{ path: join(root, "lib/said.ts"), text: saying("second") }], [{ path: join(root, "lib/word.ts"), text: `export const word = "cut";\n` }]];
    expect(await reload(verticals, changes)).toEqual({
      factories: [{ id: "films", folder: root }],
      loads: [
        { outcome: "loaded", says: "second draft", before: "first draft", hasNewTools: true },
        { outcome: "loaded", says: "second cut", before: "first draft", hasNewTools: true },
      ],
    });
  });

  // @spec INV-WF-111
  it.each([
    ["does not parse", { body: "const cut = ;" }, /index\.ts/],
    ["imports what is not there", { body: `import { gone } from "../../lib/gone";\nconsole.log(gone);` }, /gone/],
    ["ends the program that loads it", { body: "process.exit(0);" }, /It ended before it was loaded/],
    ["has another pass mark, which only a person decides", { passMark: 60 }, /not what Factorify was started with: rubric films-rubric \(passThreshold\)/],
  ])("stays in use as it was when a change %s", async (_, change, why) => {
    const { verticals, index } = checkout();
    const answer = await reload(verticals, [[{ path: index, text: film(change) }]]);
    expect(answer).toMatchObject({ loads: [{ says: "first draft", before: "first draft", hasNewTools: false }] });
    expect(JSON.stringify(answer)).toMatch(why);
  });

  it("is in the folder of its vertical where nothing else is known of it", async () => {
    const [alone, ignored] = [checkout({ isGit: false }), checkout()];
    // As a private vertical in a checkout of Factorify's: that repository is not the factory's code.
    writeFiles(ignored.root, { ".gitignore": "factories/*\n" });
    const found = await Promise.all([alone, ignored].map(({ verticals }) => reload(verticals, [])));
    expect(found).toEqual([alone, ignored].map(({ verticals }) => ({ factories: [{ id: "films", folder: join(verticals, "films") }], loads: [] })));
  });
});

// @spec INV-WF-112
it("says what a change changes that only a person decides", () => {
  const vertical = {
    id: "lab",
    factories: [{ id: "films", approvalMode: "auto_approve", workflow: { name: "films", version: 1 }, supervisor: { every: "30 minutes" } }],
    rubrics: [{ id: "look", passThreshold: 80, criteriaJson: "[]" }],
    arms: [{ id: "films/dry", configJson: "{}" }],
  };
  const differs = (after: object) => whatDiffers(JSON.stringify(vertical), JSON.stringify({ ...vertical, ...after }));
  const [films, look, dry] = [...vertical.factories, ...vertical.rubrics, ...vertical.arms];
  expect(differs({})).toEqual([]);
  expect(differs({ rubrics: [{ ...look, passThreshold: 60, criteriaJson: "[1]" }] })).toEqual(["rubric look (passThreshold, criteriaJson)"]);
  expect(differs({ factories: [{ ...films, workflow: { name: "films", version: 2 }, supervisor: undefined }] })).toEqual(["factory films (workflow, supervisor)"]);
  expect(differs({ arms: [{ ...dry, configJson: `{"tone":"dry"}` }, { id: "films/new" }] })).toEqual(["arm films/dry (configJson)", "arm films/new (id)"]);
  expect(differs({ factories: [] })).toEqual(["factory films (id, approvalMode, workflow, supervisor)"]);
  expect(differs({ name: "Another" })).toEqual(["the vertical itself"]);
  expect(whatDiffers(JSON.stringify(vertical), "null")).toEqual(["what the vertical exports"]);
});
