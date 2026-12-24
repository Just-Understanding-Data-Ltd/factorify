import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

const root = join(import.meta.dirname, "../../..");
const tsc = join(dirname(createRequire(import.meta.url).resolve("typescript/package.json")), "bin/tsc");

const SETUP = `import { Effect, FileSystem, Schema } from "effect";
import { Workflow } from "effect/workflow";
import { Agent, type Criteria, defineFactory, judge, runChild, workflow } from "../../src/index";
import { testFactory } from "../../src/testing";
const [Writer, Critic] = [Agent("writer"), Agent("critic")];
const settings = { tone: Schema.Literals(["direct", "dry"]), words: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(300))) };
const input = Schema.Struct({ audience: Schema.optionalKey(Schema.String) });
export const article = workflow("article", { version: 1, input, agents: [Writer, Critic], settings }, (_, run) => Effect.succeed(run.settings.tone));
const criteria = { length: { label: "300 words at most", blocker: true }, links: { label: "Every link works" } } satisfies Criteria;
export const editorial = defineFactory({ workflow: article, rubric: { passMark: 85, criteria }, arms: { direct: { settings: { tone: "direct" } }, dry: { settings: { tone: "dry" } } } });
const [title, workflow_] = ["A", { workflow: article }];
const usual = { workflow: workflow("usual", { version: 1, input, agents: [Writer], settings: { mood: Schema.Literals(["warm", "cold"]).pipe(Schema.withDecodingDefaultKey(Effect.succeed("warm"))) } }, () => Effect.succeed("done")) };
const Film = Workflow.make("film", { payload: { topic: Schema.String }, success: Schema.String, idempotencyKey: ({ topic }) => topic });
`;
const TONES = '{ readonly tone: "direct" | "dry"; readonly words?: number; }';

/** Slips that an agent makes, and what the compiler has to say of each, and at which place (^): which key is wrong, and which there are. */
const SLIPS = {
  "a setting that the workflow does not have": ['defineFactory({ ...workflow_, arms: { dry: { settings: { ^tonne: "dry" } } } });', `'tonne' does not exist in type '${TONES}'. Did you mean to write 'tone'?`],
  "a value that the setting does not have": ['defineFactory({ ...workflow_, arms: { dry: { settings: { ^tone: "bold" } } } });', `Type '"bold"' is not assignable to type '"direct" | "dry"'`],
  "a setting without a default that is left out": ["defineFactory({ ...workflow_, arms: { dry: { ^settings: { words: 3 } } } });", `Property 'tone' is missing in type '{ words: number; }' but required in type '${TONES}'`],
  "no settings at all": ['defineFactory({ ...workflow_, arms: { ^dry: { model: "small" } } });', `Property 'settings' is missing in type '{ model: string; }' but required in type`],
  "an agent that the workflow does not have": [
    'defineFactory({ ...workflow_, arms: { dry: { settings: { tone: "dry" }, agents: { ^wirter: { model: "small" } } } } });',
    "'wirter' does not exist in type '{ readonly critic?: WrittenSettings; readonly writer?: WrittenSettings; }'. Did you mean to write 'writer'?",
  ],
  // Where every setting has a default, so that the arms can be left out.
  "a value that a setting with a default does not have": ['defineFactory({ ...usual, arms: { one: { settings: { ^mood: "hot" } } } });', `Type '"hot"' is not assignable to type '"cold" | "warm" | undefined'`],
  "a status that no arm has": ['defineFactory({ ...usual, arms: { one: { ^status: "actve" } } });', `Type '"actve"' is not assignable to type '"active" | "candidate" | "retired"'. Did you mean '"active"'?`],
  "a model that is no text": ['defineFactory({ ...usual, arms: { one: { agents: { writer: { ^model: 3 } } } } });', "Type 'number' is not assignable to type 'string'"],
  "a weight that is no number": ['defineFactory({ ...usual, rubric: { passMark: 85, criteria: { facts: { label: "True", ^weight: "3" } } } });', "Type 'string' is not assignable to type 'number'"],
  // A list, which is the older form, has a length too.
  "a slip in the only criterion, called length": ['defineFactory({ ...usual, rubric: { passMark: 85, criteria: { length: { label: "Short", ^wieght: 2 } } } });', "'wieght' does not exist in type 'Criterion'. Did you mean to write 'weight'?"],
  "a criterion that does not say what it asks": ["defineFactory({ ...usual, rubric: { passMark: 85, criteria: { ^facts: { weight: 3 } } } });", "Property 'label' is missing in type '{ weight: number; }' but required in type 'Criterion'"],
  // The older form says it as well.
  "an agent in a list of arms that the workflow does not have": ['defineFactory({ ...usual, arms: [{ slug: "one", config: { agents: { ^wirter: {} } } }] });', "'wirter' does not exist in type '{ readonly writer?: WrittenSettings; }'. Did you mean to write 'writer'?"],
  "an agent to improve that the workflow does not have": [
    'defineFactory({ ...workflow_, arms: { dry: { settings: { tone: "dry" } } }, improve: { agents: [^"editor"] } });',
    `Type '"editor"' is not assignable to type '"critic" | "writer"'`,
  ],
  "a supervisor that does not say 5 of what": [
    'defineFactory({ ...usual, supervisor: { agent: Critic, ^every: 5, prompt: "Look." } });',
    "Type 'number' is not assignable to type '`${number} day` | `${number} days` | `${number} hour`",
  ],
  "a setting that is called what an arm calls something else": ['workflow("a", { version: 1, input, settings: { ^model: Schema.String } }, () => Effect.succeed("done"));', `"model means something else in an arm: give this setting another name"`],
  "a setting that the code reads and nobody declared": ['workflow("a", { version: 1, input, settings }, (_, run) => Effect.succeed(run.settings.^tonne));', `Property 'tonne' does not exist on type '{ readonly tone: "direct" | "dry"; readonly words: number; }'. Did you mean 'tone'?`],
  "an arm of a child run that its factory does not have": ['export const a = runChild("a", editorial, { title, input: {}, ^arm: "drry" });', `Type '"drry"' is not assignable to type '"direct" | "dry" | undefined'. Did you mean '"dry"'?`],
  "an input that a child run does not take": ['export const b = runChild("b", editorial, { title, input: { ^audiense: "anglers" } });', "'audiense' does not exist in type '{ readonly audience?: string; }'. Did you mean to write 'audience'?"],
  "an arm in a test that the factory does not have": ['export const f = testFactory(editorial, { ^arm: "wet", input: {} });', `Type '"wet"' is not assignable to type '"direct" | "dry"'`],
  "an input in a test that a run does not take": ['export const g = testFactory(editorial, { input: { ^audience: 3 } });', "Type 'number' is not assignable to type 'string'"],
  "what a test takes from the factory": ['export const h = testFactory(editorial, { input: {}, ^passMark: 90 });', "'passMark' does not exist in type 'FactoryTestOptions<{ readonly audience?: string; }, \"direct\" | \"dry\">'"],
  "a child's workflow without its factory": ['export const c = runChild("c", article, ^{ title, input: {} });', "Property 'factoryId' is missing in type"],
  "a workflow of Effect's without its code": ["export const i = defineFactory(^{ workflow: Film });", "Property 'layer' is missing in type"],
  "code for a workflow of Effect's that takes a service nobody gives it": [
    'export const j = defineFactory({ workflow: Film, ^layer: Film.toLayer(() => Effect.as(Effect.service(FileSystem.FileSystem), "done")) });',
    "Type 'FileSystem' is not assignable to type",
  ],
  "somebody who does not approve": ['defineFactory({ ...workflow_, arms: { dry: { settings: { tone: "dry" } } }, ^approval: "never" });', `Type '"never"' is not assignable to type '"afterwards" | "auto" | "person" | { readonly from: number; }'`],
  "what a criterion does not say": ['defineFactory({ ...workflow_, arms: { dry: { settings: { tone: "dry" } } }, rubric: { passMark: 85, criteria: { facts: { label: "True", ^hardBlocker: true } } } });', "'hardBlocker' does not exist in type 'Criterion'"],
  "a criterion that a judge in code leaves out": ['export const d = judge("d", { by: criteria, ^handler: Effect.succeed({ length: { passed: true } }) });', "Property 'links' is missing in type '{ length: { passed: boolean; }; }' but required in type '{ readonly length: Checked; readonly links: Checked; }'"],
  "a criterion that a judge in code makes up": [
    'export const e = judge("e", { ^by: criteria, handler: Effect.succeed({ length: { passed: true }, links: { passed: true }, tone: { passed: true } }) });',
    "Property 'tone' is missing in type '{ length: { label: string; blocker: true; }; links: { label: string; }; }' but required in type",
  ],
} as const;

let folder: string;
beforeAll(() => {
  // In the package, so that the compiler finds what it imports.
  const modules = join(import.meta.dirname, "../node_modules");
  mkdirSync(modules, { recursive: true });
  folder = mkdtempSync(join(modules, ".type-errors-"));
});
afterAll(() => rmSync(folder, { recursive: true, force: true }));

it("say what is wrong with a factory where it is wrong, and what there is", () => {
  const slips = Object.entries(SLIPS);
  writeFileSync(join(folder, "tsconfig.json"), JSON.stringify({ extends: join(root, "tsconfig.json"), compilerOptions: { types: [], noEmit: false, declaration: true, emitDeclarationOnly: true, outDir: "out", rootDir: root }, include: ["slips.ts"], exclude: [] }));
  writeFileSync(join(folder, "slips.ts"), SETUP + slips.map(([, [code]]) => code.replace("^", "")).join("\n"));
  const { stdout } = spawnSync(process.execPath, [tsc, "--project", folder, "--pretty", "false"], { cwd: folder, encoding: "utf8" });
  // Each error begins a line with its place, and what belongs to it is indented.
  const errors = stdout.split(/^(?=\S)/m);
  const first = SETUP.split("\n").length;
  const inSetup = (error: string) => Number(/^slips\.ts\((\d+),/.exec(error)?.[1] ?? 0) < first;
  expect(errors.filter(inSetup), "errors of the SDK itself, or of the lines before the slips").toEqual([]);
  const missed = slips.flatMap(([slip, [code, says]], index) => {
    const said = errors.filter((error) => error.startsWith(`slips.ts(${first + index},`));
    const isThere = said.some((error) => error.startsWith(`slips.ts(${first + index},${code.indexOf("^") + 1})`) && error.includes(says));
    return isThere ? [] : [`For ${slip} it must say, at the ^:\n${code}\n${says}\nIt says:\n${said.join("") || "nothing"}`];
  });
  expect(missed.join("\n")).toBe("");
  // The types themselves are short enough to read where an editor shows them.
  const types = readFileSync(join(folder, "out", folder.slice(root.length), "slips.d.ts"), "utf8").replace(/\s+/g, " ").replace(/import\("[^"]+"\)\./g, "");
  expect(types).toContain(`article: Workflow<{ readonly audience?: string; }, Schema.Json, ${TONES}, "critic" | "writer">;`);
  expect(types).toContain('editorial: Factory<{ readonly audience?: string; }, Schema.Json, "direct" | "dry">;');
});
