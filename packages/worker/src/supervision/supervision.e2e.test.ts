/** A supervisor that finds a fault, stops its factory, changes the code, proves the change and starts the factory again, on a real control plane with a real worker. */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readJson } from "@factorify/control-plane/testing";
import { step, workflow } from "@factorify/sdk";
import { interceptFetch, tempDir } from "@factorify/testing/testing";
import { Effect, Schema } from "effect";
import { expect, it, vi } from "vitest";
import { fakeCredential, openLab, pluginOf } from "../testing";
import type { SupervisedFactory } from "./factory-code";

const Standing = Schema.Struct({
  doing: Schema.NullOr(Schema.String),
  isEnding: Schema.Boolean,
  stopped: Schema.NullOr(Schema.Struct({ by: Schema.String, reason: Schema.String })),
  launches: Schema.Array(Schema.Struct({ runId: Schema.String, status: Schema.String, looks: Schema.Array(Schema.Struct({ found: Schema.String })) })),
});
const Alerts = Schema.Struct({ alerts: Schema.Array(Schema.Struct({ kind: Schema.String, detail: Schema.String })) });
const Asked = Schema.fromJsonString(Schema.Struct({ messages: Schema.Array(Schema.Struct({ role: Schema.String, content: Schema.NullOr(Schema.String) })) }));

type Turn = { readonly name: string; readonly input: Schema.JsonObject } | { readonly answer: Schema.JsonObject };
const use = (name: string, input: Schema.JsonObject = {}): Turn => ({ name, input });

/** A model that does these things in order, each time it is asked. Answers with what it was told. */
const scripted = (turns: ReadonlyArray<Turn>) => {
  const left = [...turns];
  const told: Array<string> = [];
  fakeCredential(() => ({ providerId: "openai-compat", authMode: "api_key", baseUrl: "http://gateway.test/v1", apiKey: "a-test-key" }));
  interceptFetch((url, init) => {
    if (!url.endsWith("/chat/completions")) return undefined;
    told.push(Schema.decodeUnknownSync(Asked)(init?.body).messages.at(-1)?.content ?? "");
    const turn = left.shift() ?? { answer: { found: "Nothing is left to do." } };
    const choice =
      "answer" in turn
        ? { delta: { content: JSON.stringify(turn.answer) }, finish_reason: "stop" }
        : { delta: { tool_calls: [{ index: 0, id: `call-${left.length}`, function: { name: turn.name, arguments: JSON.stringify(turn.input) } }] }, finish_reason: "tool_calls" };
    return new Response(`data: ${JSON.stringify({ choices: [choice] })}\n\ndata: [DONE]\n\n`);
  });
  return told;
};

const films = (captions: string) => workflow("films", { version: 1, input: Schema.Struct({}) }, () => step("captions", Effect.succeed(captions)));

/** A factory whose code is one file, and a worker that has it. */
const open = async () => {
  const folder = tempDir();
  const code = join(folder, "captions.txt");
  writeFileSync(code, "1 | 000 steps");
  const load = Effect.sync(() => ({ workflows: [films(readFileSync(code, "utf8"))], use: () => undefined }));
  const factory: SupervisedFactory = { id: "films", folder, tools: () => [], check: Effect.void, load };
  const supervisor = { agent: { name: "keeper", instanceId: "openai-compat", model: "m" }, every: "30 minutes", prompt: "No number is split.", test: "touch tested" } as const;
  const lab = await openLab(pluginOf({ id: "films", workflow: films(""), approvalMode: "auto_approve", supervisor }));
  await lab.work("desk", { workflows: (await Effect.runPromise(load)).workflows, supervised: [factory], queues: { agent: 1 } });
  const standing = () => readJson(fetch(`${lab.base}/v1/factories/films/supervisor`), Standing);
  return {
    ...lab,
    folder,
    standing,
    ask: (what: "look" | "stop", body: Schema.JsonObject = {}) => lab.post(`/v1/factories/films/supervisor/${what}`, body),
    stands: (how: object) => vi.waitFor(async () => expect(await standing()).toMatchObject(how), { timeout: 20_000, interval: 50 }),
    captions: async (runId: string) => (await lab.entry(runId, "captions")).outcome?.value,
  };
};

// @spec INV-WF-131
it("puts a fault right while nobody watches, and only starts the factory once a film shows that it is gone", async () => {
  const told = scripted([
    use("look_at_run", { run: "one" }),
    use("stop_factory", { reason: "Captions split a number" }),
    use("write_file", { path: "captions.txt", text: "1,000 steps" }),
    use("start_factory"),
    use("load_change", { changed: "Numbers stay together" }),
    use("start_factory"),
    use("make_again", { run: "one", from_step: "captions", note: "Numbers stay together" }),
    { answer: { found: "Captions split a number. Changed that, and made one film again.", again_in_minutes: 20 } },
    use("look_at_run", { run: "one" }),
    use("start_factory"),
    { answer: { found: "The number is whole now." } },
  ]);
  const lab = await open();
  await lab.push("films", "one");
  await lab.until("one", "passed");
  expect(await lab.captions("one")).toBe("1 | 000 steps");

  await lab.ask("look", { message: "Look at the numbers" });
  await lab.stands({ stopped: { by: "supervisor", reason: "Captions split a number" }, launches: [{ status: "sleeping" }] });
  // It was told the fault, and could not start the factory before the change was in use and had been seen to work.
  expect(told[0]).toContain("Look at the numbers");
  expect(told[1]).toContain("1 | 000 steps");
  expect(told[4]).toContain("Call load_change first");
  expect(told[6]).not.toContain("It is started");
  expect(existsSync(join(lab.folder, "tested"))).toBe(true);
  // What it made again is let through while everything else waits.
  await lab.push("films", "two");
  await vi.waitFor(async () => expect(await lab.captions("one")).toBe("1,000 steps"), { timeout: 20_000 });
  await lab.until("one", "passed");
  expect(await lab.view("two")).toMatchObject({ status: "queued" });

  await lab.ask("look");
  await lab.stands({ stopped: null, launches: [{ status: "passed", looks: [{}, { found: "The number is whole now." }] }] });
  await lab.until("two", "passed");
  expect(await lab.captions("two")).toBe("1,000 steps");
  const { alerts } = await readJson(fetch(`${lab.base}/v1/alerts?factoryId=films`), Alerts);
  expect(alerts.map(({ kind }) => kind).sort()).toEqual(["supervisor_started", "supervisor_stopped"]);
  expect(alerts.find(({ kind }) => kind === "supervisor_started")?.detail).toContain("Numbers stay together");
}, 60_000);

// @spec INV-WF-131
// @spec INV-WF-134
it("proves a change on the worker that has it, and not on another one that goes on with the code from before", async () => {
  const told = scripted([
    use("stop_factory", { reason: "Captions split a number" }),
    use("write_file", { path: "captions.txt", text: "1,000 steps" }),
    use("load_change", { changed: "Numbers stay together" }),
    use("make_again", { run: "one", from_step: "captions", note: "Numbers stay together" }),
    { answer: { found: "Made one film again.", again_in_minutes: 20 } },
    use("start_factory"),
    { answer: { found: "The number is whole now." } },
  ]);
  const lab = await open();
  await lab.push("films", "one");
  await lab.until("one", "passed");
  // This one is idle, and asks far more often.
  await lab.work("laptop", { workflows: [films("1 | 000 steps")], queues: { agent: 1 }, pollIntervalMs: 5 });
  await lab.ask("look");
  await vi.waitFor(async () => expect(await lab.captions("one")).toBe("1,000 steps"), { timeout: 20_000 });
  expect((await lab.entry("one", "captions")).workerId).toContain("desk");
  await lab.stands({ launches: [{ status: "sleeping" }] });
  await lab.ask("look");
  await lab.stands({ stopped: null, launches: [{ status: "passed" }] });
  expect(told.at(-1)).toContain("It is started");
}, 60_000);

// @spec INV-WF-115
it("is ended by a person in the middle of what it does, and comes back when it is asked", async () => {
  const told = scripted([use("run_command", { command: "echo $$ > pid; sleep 120" }), { answer: { found: "All is well." } }]);
  const lab = await open();
  await lab.push("films", "one");
  await lab.until("one", "passed");
  await lab.ask("look");
  const pid = () => (existsSync(join(lab.folder, "pid")) ? Number(readFileSync(join(lab.folder, "pid"), "utf8")) : 0);
  await vi.waitFor(() => expect(pid()).toBeGreaterThan(0), { timeout: 20_000 });
  await lab.ask("stop", { reason: "Not now" });
  await lab.stands({ doing: null, isEnding: false, launches: [{ status: "cancelled" }] });
  await vi.waitFor(() => expect(() => process.kill(pid(), 0)).toThrow(), { timeout: 10_000 });

  await lab.ask("look");
  await lab.stands({ launches: [{ status: "passed" }, { status: "cancelled" }] });
  expect(told.at(-1)).toContain("Not now");
}, 60_000);
