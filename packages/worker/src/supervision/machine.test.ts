/** What a supervisor's machine does, in a real folder and with a control plane that only notes what it is asked. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { defineFactory, StepContext, workflow } from "@factorify/sdk";
import { failureOf, git, must, parseJson, run, tempDir } from "@factorify/testing/testing";
import { Effect, Layer, Schema } from "effect";
import { Workflow } from "effect/workflow";
import { describe, expect, it } from "vitest";
import { makeControlPlaneClient } from "../client";
import { type Answers, fakeControlPlane, registryWith } from "../testing";
import type { SupervisedFactory } from "./factory-code";
import { supervisionHost } from "./machine";
import { putBackUnloaded } from "./unloaded";

const films = (says: string) => workflow("films", { version: 1, input: Schema.Struct({}) }, () => Effect.succeed(says));

/** The step of a launch that asks. */
const asStep = Effect.provideService(StepContext, {
  runId: "run_look_1",
  step: "look-1",
  attempt: 3,
  arm: {},
  idempotencyKey: "k",
  startedBefore: false,
  feedback: undefined,
  addCost: () => Effect.void,
  publishRef: (ref) => Effect.succeed(ref),
  tools: {
    folder: "",
    askAgent: () => Effect.die("not asked"),
    runCommand: () => Effect.die("not asked"),
    generateMedia: () => Effect.die("not asked"),
    publishFile: () => Effect.die("not asked"),
  },
});

const open = async ({ answers, factory = {} }: { readonly answers?: Answers; readonly factory?: Partial<SupervisedFactory> } = {}) => {
  const folder = tempDir();
  const cp = await fakeControlPlane(answers);
  const registry = await registryWith(films("old"));
  /** The host of a worker that is started on this folder, for this factory. */
  const again = (id: string) =>
    supervisionHost(
      { id, folder, tools: () => [], check: Effect.void, load: Effect.sync(() => ({ workflows: [films("new")], use: () => undefined })), ...factory },
      makeControlPlaneClient({ baseUrl: cp.url, bearerToken: "t", workerId: "desk-supervisor" }),
      registry,
    );
  return { folder, host: again("films"), again, cp, inUse: () => registry.find({ name: "films", version: 1 }), before: registry.find({ name: "films", version: 1 }) };
};

describe("a command of a supervisor", () => {
  it("runs in the folder of the code, and tells what it printed and how it ended, also when that was badly", async () => {
    const { folder, host } = await open();
    expect(await run(asStep(host.run("pwd -P; echo oops >&2; exit 3", 1)))).toMatch(new RegExp(`${folder.split("/").at(-1)}\\noops\\n\\[exit 3\\]$`));
    expect(await run(asStep(host.run("true", 1)))).toBe("[exit 0]");
  });

  it("is told of by the end of what it printed when that is long", async () => {
    const { host } = await open();
    const said = await run(asStep(host.run("yes line | head -c 100000; echo last", 1)));
    expect(said.length).toBeLessThan(31_000);
    expect(said).toMatch(/^\[only the last 30000 characters\][^]*last\n\[exit 0\]$/);
  });

  it("does not hold up the look for ever", async () => {
    const { host } = await open();
    expect(await run(asStep(host.run("echo begun; sleep 60", 0.005)))).toBe("begun\n[stopped after 0.005 min]");
  });
});

describe("a file that a supervisor changes", () => {
  it("is written with the folders it needs, or changed where its old text is there once", async () => {
    const { folder, host } = await open();
    await run(asStep(host.write("lib/new/captions.ts", "const width = 10; // $& stays")));
    await run(asStep(host.edit("lib/new/captions.ts", "10", "$& and 20")));
    expect(readFileSync(join(folder, "lib/new/captions.ts"), "utf8")).toBe("const width = $& and 20; // $& stays");
    await run(asStep(host.write("twice.ts", "a b a")));
    for (const [text, why] of [["a", /holds that text 2 times/], ["c", /does not hold that text/]] as const) expect((await failureOf(asStep(host.edit("twice.ts", text, "x")))).message).toMatch(why);
    expect(readFileSync(join(folder, "twice.ts"), "utf8")).toBe("a b a");
  });

  it("is one of the folder, and nothing else by mistake", async () => {
    const { folder, host } = await open();
    for (const path of ["../elsewhere.ts", "/etc/hosts", "."]) expect((await failureOf(asStep(host.write(path, "x")))).message).toContain("is not in your folder");
    expect(existsSync(join(folder, "../elsewhere.ts"))).toBe(false);
    expect(await failureOf(asStep(host.edit("missing.ts", "a", "b")))).toMatchObject({ signature: "file_failed" });
  });
});

describe("a change that a supervisor loads", () => {
  // Its worker may end in between, and has the change in use when it is started again, which nobody was told of.
  // @spec INV-WF-138
  it("is asked for until it is loaded, also by a worker that was started since, and seen by nobody's version control", async () => {
    const { folder, host, again } = await open({ answers: (operation) => (operation === "record-change" ? { body: { left: 2, elsewhere: [] } } : undefined) });
    git(folder, "init", "-q");
    expect(host.hasUnloaded()).toBe(false);
    await run(asStep(host.write("captions.ts", "a")));
    expect([host.hasUnloaded(), again("films").hasUnloaded(), again("clips").hasUnloaded()]).toEqual([true, true, false]);
    expect(git(folder, "status", "--porcelain")).toBe("?? captions.ts");
    await failureOf(asStep(host.load({ changed: "x", test: "exit 1" })));
    expect(host.hasUnloaded()).toBe(true);
    await run(asStep(host.load({ changed: "x" })));
    expect([host.hasUnloaded(), again("films").hasUnloaded()]).toEqual([false, false]);
    await run(asStep(host.edit("captions.ts", "a", "b")));
    expect(again("films").hasUnloaded()).toBe(true);
  });

  // @spec INV-WF-144
  it("is told of once when its worker put it back", async () => {
    const { folder, host, cp } = await open();
    await run(asStep(host.write("captions.ts", "const")));
    must(putBackUnloaded(folder), "what is put back").keep();
    expect([existsSync(join(folder, "captions.ts")), host.hasUnloaded()]).toEqual([false, false]);
    const kept = join(folder, ".factorify/looks/put-back-films.json");
    // Its agent may have no room at first, and is asked again.
    for (const _ of [1, 2]) expect(await run(asStep(host.putBack))).toMatchObject({ files: ["captions.ts"], kept });
    must(await run(asStep(host.putBack)), "what was put back").wasHeard();
    expect(await run(asStep(host.putBack))).toBeUndefined();
    expect(cp.sent("tell")).toMatchObject([{ title: "A change that was cut off is out of the code again", needsThem: false }]);
    expect(readFileSync(kept, "utf8")).toContain("const");
  });

  // The person hears the same words once an hour, and what the first change had held was written over.
  // @spec INV-WF-144
  it("is told of and kept each time that it happens, also with the same files", async () => {
    const { folder, host, cp } = await open();
    for (const [text, name] of [["const one", "put-back-films.json"], ["const two", "put-back-films.2.json"]] as const) {
      await run(asStep(host.write("captions.ts", text)));
      must(putBackUnloaded(folder), "what is put back").keep();
      expect(await run(asStep(host.putBack))).toMatchObject({ kept: join(folder, ".factorify/looks", name) });
    }
    expect(readFileSync(join(folder, ".factorify/looks/put-back-films.json"), "utf8")).toContain("const one");
    expect(new Set(cp.sent("tell").map((notice) => JSON.stringify(notice))).size).toBe(2);
  });

  // The control plane refuses a longer notice, and no look could begin any more.
  // @spec INV-WF-144
  it("is told of also when it is of very many files", async () => {
    const { folder, host, cp } = await open();
    for (let i = 0; i < 100; i += 1) await run(asStep(host.write(`lib/${"captions/".repeat(10)}${i}.ts`, "const")));
    must(putBackUnloaded(folder), "what is put back").keep();
    expect(must(await run(asStep(host.putBack)), "what was put back").files).toHaveLength(100);
    expect(JSON.stringify(cp.sent("tell"))).toContain("and 80 more");
  });

  // A launch may be over by then, or the control plane away.
  // @spec INV-WF-144
  it("is told of at the next look when nobody heard of it at this one", async () => {
    let asked = 0;
    const { folder, host, cp } = await open({ answers: (operation) => (operation === "tell" && (asked += 1) === 1 ? { status: 409, body: { error: "The person has ended this launch" } } : undefined) });
    await run(asStep(host.write("captions.ts", "const")));
    must(putBackUnloaded(folder), "what is put back").keep();
    await failureOf(asStep(host.putBack));
    expect(await run(asStep(host.putBack))).toMatchObject({ files: ["captions.ts"] });
    expect(cp.sent("tell")).toHaveLength(2);
  });

  // @spec INV-WF-119
  it("is tested, checked, counted and only then used, by the worker that carries the factory's runs out", async () => {
    const order: Array<string> = [];
    const factory = {
      check: Effect.sync(() => void order.push("check")),
      load: Effect.sync(() => {
        order.push("load");
        return { workflows: [films("new")], use: () => void order.push("use") };
      }),
    };
    const { folder, host, cp, inUse, before } = await open({
      factory,
      answers: (operation) => {
        if (operation !== "record-change") return undefined;
        order.push(`count, tested: ${existsSync(join(folder, "tested"))}`);
        return { body: { left: 2, elsewhere: ["laptop-supervisor"] } };
      },
    });
    expect(await run(asStep(host.load({ changed: "Numbers stay together", commit: "abc", test: "touch tested" })))).toEqual({ left: 2, elsewhere: ["laptop-supervisor"] });
    expect(order).toEqual(["check", "load", "count, tested: true", "use"]);
    expect(inUse()).not.toBe(before);
    expect(cp.calls.at(-1)?.path).toBe("/v1/workers/desk-supervisor/supervision/record-change");
    expect(cp.sent("record-change")).toMatchObject([{ runId: "run_look_1", attempt: 3, changed: "Numbers stay together", commit: "abc" }]);
  });

  it("leaves the code from before in use, and is not counted, when its tests or its check fail", async () => {
    const { host, cp, inUse, before } = await open({ factory: { check: Effect.fail("rubric films (passThreshold) differs") } });
    expect((await failureOf(asStep(host.load({ changed: "x", test: "echo 3 failed; exit 1" })))).message).toMatch(/^The code from before stays in use.*did not pass:\n3 failed\n\[exit 1\]$/);
    expect((await failureOf(asStep(host.load({ changed: "x" })))).message).toContain("rubric films (passThreshold) differs");
    expect(cp.sent("record-change")).toEqual([]);
    expect(inUse()).toBe(before);
  });

  // @spec INV-WF-119
  it("is neither used nor counted when its workflows cannot take the place of those in use, and neither are its tools", async () => {
    let inUseNow = 0;
    const load = Effect.succeed({ workflows: [films("a"), films("b")], use: () => void (inUseNow += 1) });
    const { host, cp, inUse, before } = await open({ factory: { load } });
    expect((await failureOf(asStep(host.load({ changed: "x" })))).message).toBe("The code from before stays in use, because this cannot be used: Two workflows are films@1. Rename one, or raise its version");
    expect(cp.sent("record-change")).toEqual([]);
    expect([inUseNow, inUse()]).toEqual([0, before]);
  });

  it("is neither used nor counted when the layer of one of its workflows cannot be built", async () => {
    const Films = Workflow.make("films", { payload: {}, idempotencyKey: () => "one" });
    const { workflow: refused } = defineFactory({ workflow: Films, layer: Layer.provide(Films.toLayer(() => Effect.void), Layer.effectDiscard(Effect.fail({ message: "Refused" }))) });
    const { host, cp, inUse, before } = await open({ factory: { load: Effect.succeed({ workflows: [refused], use: () => undefined }) } });
    expect((await failureOf(asStep(host.load({ changed: "x" })))).message).toBe("The code from before stays in use, because this cannot be used: The layer of films@1 could not be built: Refused");
    expect(cp.sent("record-change")).toEqual([]);
    expect(inUse()).toBe(before);
  });

  it("is not used when the control plane refuses it, which is told in its own words", async () => {
    const refused = "The person has ended this launch. Do nothing more";
    const { host, inUse, before } = await open({ answers: (operation) => (operation === "record-change" ? { status: 409, body: { error: refused } } : undefined) });
    expect(await failureOf(asStep(host.load({ changed: "x" })))).toMatchObject({ message: refused });
    expect(inUse()).toBe(before);
  });
});

describe("a run that a supervisor looks at", () => {
  const file = (name: string, bytes: number, more: object = {}) => ({ name, url: `/v1/artifacts/r1/${name}`, mimeType: "text/plain", bytes, step: "draw", width: null, height: null, seconds: null, uri: `file:///artifacts/r1/attempt-1/${name}`, isMain: false, ...more });
  const about = { id: "r1", factoryId: "films", title: "Tides", status: "passed", ended: true, armId: "a", input: { topic: "tides" }, score: 91, createdAt: "2026-12-23T10:00:00.000Z" };
  const step = { name: "script", kind: "step", value: "word ".repeat(20_000), error: null, score: null, blockers: null, criteria: [] };
  const big = 50 * 1024 * 1024;
  const seen = {
    run: about,
    waitsAt: null,
    steps: [step],
    files: [file("notes.txt", 5), file("film.txt", big, { isMain: true }), file("long.txt", big), file("gone.txt", 5, { uri: null })],
    said: [],
  };
  const answers: Answers = (operation) => (operation === "read-run" ? { body: seen } : operation === "published-file" ? { body: { bytes: "of a file" } } : undefined);

  it("is told of in brief, with all of it and its files in the folder, where only the code's own version control does not see them", async () => {
    const { folder, host, cp } = await open({ answers });
    git(folder, "init", "-q");
    const told = JSON.stringify(await run(asStep(host.lookAtRun("r1", []))));
    expect(told.length).toBeLessThan(45_000);
    expect(told).toContain("(100000 characters in all)");
    const place = join(folder, ".factorify", "looks", "r1");
    expect(told).toContain(JSON.stringify({ path: join(place, "film.txt") }).slice(1, -1));
    expect(parseJson(readFileSync(join(place, "run.json"), "utf8"))).toEqual(seen);
    // What a reviewer sees first and what is small, but nothing that is big or not kept.
    expect(["notes.txt", "film.txt", "long.txt", "gone.txt"].filter((name) => existsSync(join(place, name)))).toEqual(["notes.txt", "film.txt"]);
    expect(told).toContain("Name it in `files` to have it");
    expect(git(folder, "status", "--porcelain")).toBe("");

    await run(asStep(host.lookAtRun("r1", ["long.txt"])));
    expect(existsSync(join(place, "long.txt"))).toBe(true);
    expect(cp.calls.some(({ path }) => path === "/v1/workers/desk-supervisor/runs/run_look_1/published-file")).toBe(true);
  });

  it("is seen as it is now when it was made again, also when a new file has the name and the size of the one before", async () => {
    let attempt = 1;
    const made = () => ({ ...seen, files: [file("notes.txt", 20, { uri: `file:///artifacts/r1/attempt-${attempt}/notes.txt` })] });
    const { folder, host, cp } = await open({ answers: (operation) => (operation === "read-run" ? { body: made() } : operation === "published-file" ? { body: { take: attempt } } : undefined) });
    const looked = async () => {
      await run(asStep(host.lookAtRun("r1", [])));
      return readFileSync(join(folder, ".factorify", "looks", "r1", "notes.txt"), "utf8");
    };
    expect([await looked(), await looked()]).toEqual(['{"ok":true,"take":1}', '{"ok":true,"take":1}']);
    expect(cp.calls.filter(({ path }) => path.endsWith("/published-file"))).toHaveLength(1);
    attempt = 2;
    expect(await looked()).toBe('{"ok":true,"take":2}');
  });

  it("is told of also when one of its files cannot be had, and not at all when the factory has no such run", async () => {
    const { host } = await open({ answers: (operation, body) => (operation === "published-file" ? { status: 404, body: { error: "The file is gone" } } : answers(operation, body)) });
    expect(JSON.stringify(await run(asStep(host.lookAtRun("r1", []))))).toContain("The file is gone");
    const missing = await open({ answers: () => ({ status: 404, body: { error: 'The factory has no run "r9"' } }) });
    expect(await failureOf(asStep(missing.host.lookAtRun("r9", [])))).toMatchObject({ message: 'The factory has no run "r9"' });
  });
});

it("asks everything else of the control plane, as the launch that it works for", async () => {
  const { host, cp } = await open({ answers: (operation) => (operation === "stop-factory" ? { body: { byPerson: true } } : undefined) });
  expect(await run(asStep(host.stop("Captions split a number")))).toMatchObject({ byPerson: true });
  await run(asStep(host.makeAgain({ run: "r1", fromStep: "captions", note: "Numbers stay together" })));
  await run(asStep(host.start));
  await run(asStep(host.tell({ title: "The pass mark is low", detail: "It lets split numbers pass", needsThem: true })));
  const launch = { runId: "run_look_1", attempt: 3 };
  expect(cp.calls.map(({ path, body }) => [path.split("/").at(-1), body])).toEqual([
    ["stop-factory", { ...launch, reason: "Captions split a number" }],
    ["make-again", { ...launch, run: "r1", fromStep: "captions", note: "Numbers stay together" }],
    ["start-factory", launch],
    ["tell", { ...launch, title: "The pass mark is low", detail: "It lets split numbers pass", needsThem: true }],
  ]);
});

it("tells its agent that a text is too long, and not that the control plane did not answer", async () => {
  const { host, cp } = await open();
  const { message } = await failureOf(asStep(host.tell({ title: "The captions run into each other ".repeat(10), detail: "See r1", needsThem: false })));
  expect(message).toBe('supervisors.tell: Expected a value with a length of at most 200\n  at ["title"]');
  expect(cp.calls).toEqual([]);
});
