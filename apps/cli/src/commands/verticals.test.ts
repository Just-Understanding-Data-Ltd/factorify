import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tempDir, writeFiles } from "@factorify/testing/testing";
import { expect, it } from "vitest";
import { runFactorifyCli } from "../factorify-cli";
import { readAnswer } from "./verticals";

const plugin = (id: string, more: object = {}) =>
  `export const plugin = ${JSON.stringify({
    id,
    name: id,
    version: "1",
    rubrics: [{ id: "rb", name: "R", version: "1", passThreshold: 80, criteriaJson: "[]" }],
    factories: [{ id: `${id}-films`, name: "Films", version: "1", outputType: "video/mp4", workflow: { name: "film", version: 1 }, defaultRubricId: "rb", approvalMode: "auto_approve" }],
    arms: [],
    ...more,
  })};`;

it("says what each vertical holds, and ends with 0 when all of them load", async () => {
  const folder = tempDir();
  writeFiles(folder, { "news/index.mjs": plugin("news"), "notes/README.md": "Not a vertical" });
  expect(await runFactorifyCli(["verticals", "--folder", folder])).toEqual({
    exitCode: 0,
    stdout: "verticals/news holds factory news-films and rubric rb.\n",
    stderr: "",
  });
  const { stdout } = await runFactorifyCli(["verticals", "--folder", folder, "--json"]);
  expect(readAnswer(`something that a vertical prints\n${stdout}`)?.verticals).toEqual([{ name: "news", holds: ["factory news-films", "rubric rb"], problems: [], hints: [] }]);
});

it("lists every workflow that a worker with them has, its own included", async () => {
  const { stdout } = await runFactorifyCli(["verticals", "--folder", fileURLToPath(new URL("../test-verticals", import.meta.url)), "--json"]);
  expect(readAnswer(stdout)?.workflows).toEqual(["crash@1", "page@1", "factorify-gepa@1", "factorify-disk-cleanup@1", "factorify-worktree-cleanup@1"]);
  expect(readAnswer('{"verticals":[]}')?.workflows).toBeUndefined();
});

it("ends with 1 when one does not load, or something in it has to be left out, and says why", async () => {
  const folder = tempDir();
  writeFiles(folder, { "broken/index.mjs": 'throw new Error("There is no key.\\nGet one.");', "empty/index.mjs": "export const nothing = 1;", "half/index.mjs": plugin("half", { factories: [{ id: "typo" }] }) });
  const env = { FACTORIFY_VERTICALS_DIR: folder };
  const { exitCode, stdout } = await runFactorifyCli(["verticals"], { env });
  expect(exitCode).toBe(1);
  expect(stdout.split("\n")).toEqual([
    "verticals/broken does not load.",
    "  !! Failed to load vertical plugin broken: There is no key.",
    "     Get one.",
    "verticals/empty does not load.",
    "  !! verticals/empty: it needs `export default definePlugin({ id, factories })`",
    "verticals/half holds rubric rb.",
    "  !! verticals/half: factory typo has no workflow, so nothing could carry out its runs, and was skipped",
    "",
  ]);
  const json = await runFactorifyCli(["verticals", "--json"], { env });
  expect(json.exitCode).toBe(1);
  expect(readAnswer(json.stdout)?.verticals.map(({ name, holds }) => [name, holds])).toEqual([["broken", []], ["empty", []], ["half", ["rubric rb"]]]);
});

it("leaves out the arms that the control plane does, such as one that sets an agent its factory does not have", async () => {
  const folder = tempDir();
  const arm = (id: string, config: object) => ({ id, factoryId: "news-films", slug: id, configJson: JSON.stringify(config), status: "active" });
  writeFiles(folder, { "news/index.mjs": plugin("news", { arms: [arm("good", { model: "small" }), arm("typo", { agents: { wirter: { model: "small" } } }), arm("deep", { reasoning: "huge" })] }) });
  const { exitCode, stdout } = await runFactorifyCli(["verticals", "--folder", folder]);
  expect(exitCode).toBe(1);
  expect(stdout).toContain("verticals/news holds factory news-films, rubric rb and arm good.");
  expect(stdout).toContain('  !! verticals/news: arm typo was skipped: The arm sets "wirter", which the factory does not declare. Its agents: none');
  expect(stdout).toContain("  !! verticals/news: arm deep was skipped: The arm's settings for agents cannot be used");
});

it("ends with 0 when something in one works but is likely a mistake, which it says all the same", async () => {
  const folder = tempDir();
  writeFiles(folder, { "a/index.mjs": plugin("news"), "b/index.mjs": plugin("news") });
  const { exitCode, stdout } = await runFactorifyCli(["verticals", "--folder", folder]);
  expect(exitCode).toBe(0);
  expect(stdout).toContain('\n  ! verticals/b: "Films" has the id "news-films", which "Films" in verticals/a has too.');
  // An older version does not speak of hints.
  expect(readAnswer('{"verticals":[{"name":"news","holds":[],"problems":[]}]}')?.verticals).toEqual([{ name: "news", holds: [], problems: [] }]);
});

it("says which folders are no vertical although they hold code", async () => {
  const folder = tempDir();
  writeFiles(folder, { "news/index.mjs": plugin("news"), "notes/notes.ts": "", ".old/index2.ts": "", "node_modules/a/b.ts": "", "texts/README.md": "", "films/README.md": "", "films/node_modules/a/b.ts": "", "deep/src/index.ts": "" });
  const { exitCode, stdout } = await runFactorifyCli(["verticals", "--folder", folder]);
  const why = (name: string) => `! verticals/${name} has no index.ts, so it is no vertical. That is fine for code that others share. A vertical exports its factories there: export default definePlugin({ id, factories })\n`;
  expect({ exitCode, stdout }).toEqual({ exitCode: 0, stdout: `verticals/news holds factory news-films and rubric rb.\n${why("deep")}${why("notes")}` });
  // An update, also one from an older version, refuses when a vertical that is new to it holds nothing.
  expect(readAnswer((await runFactorifyCli(["verticals", "--folder", folder, "--json"])).stdout)?.verticals.map(({ name }) => name)).toEqual(["news"]);
});

it("ends with 1 when two of them have a workflow of one name and version, as a copy of the example has: no worker starts with these", async () => {
  const folder = tempDir();
  // How @factorify/sdk marks a workflow, which code outside the repository cannot import here.
  const code = (id: string) => `${plugin(id)}\nplugin.factories[0].workflow = { name: "film", version: 1, "~@factorify/sdk/Workflow": () => undefined };`;
  writeFiles(folder, { "a/index.mjs": code("a") });
  expect((await runFactorifyCli(["verticals", "--folder", folder])).exitCode).toBe(0);
  writeFiles(folder, { "b/index.mjs": code("b") });
  const { exitCode, stdout } = await runFactorifyCli(["verticals", "--folder", folder]);
  expect(stdout.split("\n").slice(-2)).toEqual(["!! No worker starts with these: two workflows are film@1. Rename one, or raise its version.", ""]);
  expect(exitCode).toBe(1);
});

it("says so when there is none, or no such folder", async () => {
  const folder = tempDir();
  expect(await runFactorifyCli(["verticals", "--folder", folder])).toEqual({ exitCode: 0, stdout: `There is no vertical in ${folder}.\n`, stderr: "" });
  expect((await runFactorifyCli(["verticals", "--folder", join(folder, "absent")])).stderr).toBe(`There is no folder ${join(folder, "absent")}.\n`);
});

it("cannot be read from what is not its answer", () => {
  expect(readAnswer("")).toBeUndefined();
  expect(readAnswer("SyntaxError: Unexpected token\n    at main")).toBeUndefined();
});
