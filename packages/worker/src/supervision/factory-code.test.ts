/** Verticals loaded, changed and loaded again, each by a process of its own: a test runner loads modules in its own way. */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { git, must, parseJson, tempDir, writeFiles } from "@factorify/testing/testing";
import { describe, expect, it, vi } from "vitest";
import { whatDiffers } from "./factory-code";
import type { Reload } from "./testing";
import { unloadedIn } from "./unloaded";

// Every test starts several programs that load TypeScript, which takes a while on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const PROGRAM = fileURLToPath(new URL("./testing.ts", import.meta.url));
const REPO = fileURLToPath(new URL("../../../../", import.meta.url));

const EARLIER = `previousWorkflows: [workflow("films", { version: 0, input: Schema.Struct({}) }, () => Effect.succeed("before"))],`;
const film = ({ passMark = 80, body = "", earlier = EARLIER } = {}) => `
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
      ${earlier}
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
const reload = async (verticals: string, changes: Reload["changes"], leaves: Reload["leaves"] = []) => {
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", PROGRAM, JSON.stringify({ verticals, changes, leaves } satisfies Reload)], { cwd: REPO });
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
    ["drops an earlier version, which runs may still wait for", { earlier: "" }, /no longer has films@0/],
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

describe("a change that a supervisor was cut off in", () => {
  const BROKEN = "export const said: string = (";

  // @spec INV-WF-144
  it("is put back when the code does not load with it, as each file was before, which somebody else may have changed", async () => {
    const { root, verticals, index } = checkout();
    const [said, word, added] = [join(root, "lib/said.ts"), join(root, "lib/word.ts"), join(root, "lib/added.ts")];
    git(root, "add", ".");
    git(root, "-c", "user.name=a", "-c", "user.email=a@example.com", "commit", "--quiet", "-m", "Before");
    // What a person was at, in the very file that the supervisor changes, and in another one.
    writeFiles(root, { "lib/said.ts": saying("a person's") });
    const mine = film({ body: "// Mine" });
    writeFiles(root, { "factories/films/index.ts": mine });
    await reload(verticals, [], [{ path: said, text: saying("half") }, { path: said, text: BROKEN }, { path: added, text: "export {" }, { path: word, text: `export const word = "cut";\n` }]);
    writeFiles(root, { "lib/word.ts": `export const word = "a person's since";\n` });

    const answer = await reload(verticals, [[]]);
    expect(answer).toMatchObject({ factories: [{ id: "films" }], loads: [{ outcome: "loaded", says: "a person's a person's since" }] });
    expect(JSON.stringify(answer)).toMatch(/That was a change its supervisor had not finished, so these files were put back as they were before it: lib\/said\.ts, lib\/added\.ts/);
    expect([readFileSync(said, "utf8"), existsSync(added), readFileSync(index, "utf8")]).toEqual([saying("a person's"), false, mine]);
    // Its supervisor hears of it once, and what it had written is kept.
    const { putBack } = unloadedIn(root, "films");
    const { files, kept, wasTold } = must(putBack(), "what was put back");
    expect(files).toContain("lib/said.ts");
    wasTold();
    expect(readFileSync(kept, "utf8")).toContain(BROKEN);
    expect(putBack()).toBeUndefined();
  });

  // @spec INV-WF-144
  it("is left as it is when the code loads with it, does not load without it either, or its supervisor is at work", async () => {
    const { root, verticals } = checkout();
    const said = join(root, "lib/said.ts");
    await reload(verticals, [], [{ path: said, text: saying("unloaded") }]);
    expect(await reload(verticals, [[]])).toMatchObject({ loads: [{ says: "unloaded draft" }] });

    await reload(verticals, [], [{ path: said, text: BROKEN }]);
    writeFiles(root, { "factories/films/index.ts": film({ body: "const cut = ;" }) });
    expect(await reload(verticals, [])).toMatchObject({ factories: [] });
    expect([readFileSync(said, "utf8"), unloadedIn(root, "films").isAny()]).toEqual([BROKEN, true]);

    writeFiles(root, { "factories/films/index.ts": film(), "lib/said.ts": saying("first") });
    unloadedIn(root, "films").add(said, BROKEN);
    writeFiles(root, { "lib/said.ts": BROKEN });
    expect(await reload(verticals, [])).toMatchObject({ factories: [] });
    expect(readFileSync(said, "utf8")).toBe(BROKEN);
  });

  // After a restart of the machine both start at once. One of them put the files back, and the other went on without the vertical.
  // @spec INV-WF-147
  it("is out of the code of every worker of the machine that starts then", async () => {
    const { root, verticals } = checkout();
    await reload(verticals, [], [{ path: join(root, "lib/said.ts"), text: BROKEN }]);
    const workers = await Promise.all([1, 2, 3].map(() => reload(verticals, [[]])));
    for (const worker of workers) expect(worker).toMatchObject({ factories: [{ id: "films" }], loads: [{ says: "first draft" }] });
    expect(unloadedIn(root, "films").putBack()).toMatchObject({ files: ["lib/said.ts"] });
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
