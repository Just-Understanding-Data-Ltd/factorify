/** What goes wrong with a run, end to end: steps that fail, stop, or lose their worker, and code that changes. */
import { copyFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { agent, command, humanReview, publishRef, step, StepContext, workflow } from "@factorify/sdk";
import { Effect, Fiber, Schema } from "effect";
import { describe, expect, it, vi } from "vitest";
import { interceptFetch, tempDir } from "@factorify/testing/testing";
import { fakeClaude, linesOf, node, openLab, pluginOf } from "./testing";

const Nothing = Schema.Struct({});
const queues = { agent: 1 };

/** Notes that it ran, and the first `failures` times fails in a way that may pass. */
const flaky = (did: string, failures: number) =>
  command(
    node(
      `const did=process.argv[1];fs.appendFileSync(did,Date.now()+"\\n");
       const n=fs.readFileSync(did,"utf8").trim().split("\\n").length;
       if(n<=Number(process.argv[2])){console.error("busy");process.exit(75)}
       console.log("done at try "+n)`,
      did,
      String(failures),
    ),
  );

/** Prints what it has cost so far, says that it is up, and never ends by itself. */
const endless = (did: string, costMillicents: number) =>
  command(node(`console.log(JSON.stringify({costMillicents:${costMillicents},providerId:"p"}));fs.appendFileSync(process.argv[1],"up\\n");setInterval(()=>{},1000)`, did));

describe("a step that fails", () => {
  // @spec INV-WF-008
  it("is tried again after a longer wait each time, without repeating what was finished", async () => {
    const did = join(tempDir(), "did");
    const plan = join(tempDir(), "plan");
    const upload = workflow("upload", { version: 1, input: Nothing }, () => Effect.andThen(step("plan", flaky(plan, 0)), step("send", flaky(did, 2))));
    const lab = await openLab(pluginOf({ id: "uploads", workflow: upload }), {
      config: "[retry]\ninitial_interval_sec = 1\nbackoff_coefficient = 2\nmax_attempts = 5\n",
    });
    await lab.push("uploads", "run_upload");
    await lab.work("one", { workflows: [upload], queues });
    await lab.until("run_upload", "passed");
    expect((await lab.entry("run_upload", "send")).outcome).toEqual({ ok: true, value: "done at try 3" });
    expect(await lab.view("run_upload")).toMatchObject({ attempts: 3 });
    const [first = 0, second = 0, third = 0] = linesOf(did).map(Number);
    expect(second - first).toBeGreaterThanOrEqual(1_000);
    expect(third - second).toBeGreaterThanOrEqual(2_000);
    expect(linesOf(plan)).toHaveLength(1);
  }, 60_000);

  // @spec INV-DISPATCH-071, INV-WF-097
  it("waits for the next day when the day's cap refuses it, without using up its only try", async () => {
    const did = join(tempDir(), "did");
    const buy = (name: string) => step(name, command(node(`fs.appendFileSync(process.argv[1],"${name}\\n");console.log(JSON.stringify({costMillicents:60}))`, did), { spends: "shop" }));
    const shop = workflow("shop", { version: 1, input: Nothing }, () => Effect.andThen(buy("one"), Effect.andThen(buy("two"), buy("three"))));
    const lab = await openLab(pluginOf({ id: "shops", workflow: shop }), {
      config: "[retry]\ninitial_interval_sec = 0\nmax_attempts = 1\n[spend]\nenforced = true\ndaily_utc_max_millicents = 100\n",
    });
    await lab.push("shops", "run_shop");
    await lab.work("desk", { workflows: [shop], queues });
    await vi.waitFor(async () => expect((await lab.view("run_shop")).last_error).toContain("Today's spend cap"), { timeout: 20_000 });
    // What one call costs is not known before, so the second one could pass the cap.
    expect(await lab.view("run_shop")).toMatchObject({ status: "queued", attempts: 1, cost_millicents: 120 });
    expect(await lab.journal("run_shop")).toEqual(["one: completed", "two: completed", "three: running"]);
    await sleep(500);
    expect(await lab.view("run_shop")).toMatchObject({ status: "queued", attempts: 1 });
    expect(linesOf(did)).toEqual(["one", "two"]);
  }, 60_000);

  // @spec INV-DISPATCH-116
  it("is tried again when its program has hung, for as long as config.toml says", async () => {
    const did = join(tempDir(), "did");
    const once = `const first=!fs.existsSync(process.argv[1]);fs.appendFileSync(process.argv[1],"up\\n");if(first)setInterval(()=>{},1000);else console.log("done")`;
    const film = workflow("film", { version: 1, input: Nothing }, () => step("render", command(node(once, did))));
    const lab = await openLab(pluginOf({ id: "films", workflow: film }), { config: "[retry]\ninitial_interval_sec = 0\nmax_attempts = 2\n[workers]\nhung_after_min = 0.03\n" });
    await lab.push("films", "run_film");
    await lab.work("one", { workflows: [film], queues });
    await lab.until("run_film", "passed");
    expect(linesOf(did)).toHaveLength(2);
    expect(await lab.view("run_film")).toMatchObject({ attempts: 2 });
  }, 60_000);

  // @spec INV-WF-080
  it("is stopped when it hangs, and gives back its place for the next try", async () => {
    let tries = 0;
    const call = Effect.suspend(() => ((tries += 1) === 1 ? Effect.never : Effect.succeed("answered")));
    const ask = workflow("ask", { version: 1, input: Nothing }, () => step("call", { needs: ["service"], timeout: "1 second" }, call));
    const lab = await openLab(pluginOf({ id: "calls", workflow: ask }), { config: "[retry]\ninitial_interval_sec = 0\n" });
    await lab.push("calls", "run_call");
    await lab.work("one", { workflows: [ask], queues: { service: 1 } });
    await lab.until("run_call", "passed");
    expect(await lab.view("run_call")).toMatchObject({ attempts: 2 });
    expect((await lab.entry("run_call", "call")).outcome).toEqual({ ok: true, value: "answered" });
  }, 60_000);

  // @spec INV-WF-009
  it("fails the run with its own words once the retries are used up", async () => {
    const did = join(tempDir(), "did");
    const upload = workflow("upload", { version: 1, input: Nothing }, () => step("send", flaky(did, 99)));
    const lab = await openLab(pluginOf({ id: "uploads", workflow: upload }), { config: "[retry]\ninitial_interval_sec = 0\nmax_attempts = 3\n" });
    await lab.push("uploads", "run_upload");
    await lab.work("one", { workflows: [upload], queues });
    await lab.until("run_upload", "failed");
    const { attempts, last_error } = await lab.view("run_upload");
    expect(attempts).toBe(3);
    expect(last_error).toContain("busy");
    expect(linesOf(did)).toHaveLength(3);
  }, 60_000);

  // @spec INV-WF-066
  it("ends the run for good when another run has what it published, and is not done again", async () => {
    let posted = 0;
    const post = Effect.suspend(() => {
      posted += 1;
      return Effect.as(publishRef({ system: "cms", kind: "article", externalId: "a-1", publishedAt: "2026-06-01T10:00:00Z" }), "posted");
    });
    const posts = workflow("posts", { version: 1, input: Nothing }, () => step("post", post));
    const lab = await openLab(pluginOf({ id: "posts", workflow: posts }), { config: "[retry]\ninitial_interval_sec = 0\n" });
    await lab.push("posts", "run_first");
    await lab.work("one", { workflows: [posts], queues });
    await lab.until("run_first", "passed");
    await lab.push("posts", "run_second");
    await lab.until("run_second", "failed");
    const { attempts, last_error } = await lab.view("run_second");
    expect([attempts, posted]).toEqual([1, 2]);
    expect(last_error).toContain('External ref cms/article/a-1 already belongs to run "run_first"');
  }, 60_000);

  it("asks an agent again when its answer does not fit, and hands on the typed one", async () => {
    const asked = fakeClaude(`return n === 0 ? "Tides, I would say." : 'Here you are: {"facts":["The moon pulls the sea"],"sure":true}';`);
    const Facts = Schema.Struct({ facts: Schema.NonEmptyArray(Schema.String), sure: Schema.Boolean });
    const essay = workflow("essay", { version: 1, input: Nothing }, () =>
      Effect.gen(function* () {
        const found = yield* agent("research", { prompt: "List the facts", returns: Facts });
        return yield* step("write", Effect.succeed(`${found.value.facts[0]}${found.value.sure ? "." : "?"}`));
      }),
    );
    const lab = await openLab(pluginOf({ id: "essays", workflow: essay }));
    await lab.push("essays", "run_essay");
    await lab.work("one", { workflows: [essay], queues });
    await lab.until("run_essay", "passed");
    expect(linesOf(asked)).toHaveLength(2);
    expect(linesOf(asked)[0]).toContain("Answer only with JSON that fits this JSON Schema");
    expect((await lab.entry("run_essay", "write")).outcome).toEqual({ ok: true, value: "The moon pulls the sea." });
    expect(await lab.view("run_essay")).toMatchObject({ attempts: 2 });
  }, 60_000);

  // @spec INV-WF-007
  it("stops the steps beside it, and what those had spent still counts", async () => {
    const did = join(tempDir(), "did");
    const wait = (n: number) => node(`setInterval(()=>{if(fs.existsSync(process.argv[1])&&fs.readFileSync(process.argv[1],"utf8").split("up").length>${n})process.exit(3)},20)`, did);
    const pair = workflow("pair", { version: 1, input: Nothing }, () =>
      Effect.all(
        [
          step("command", endless(did, 15)),
          step(
            "own-code",
            Effect.gen(function* () {
              const { addCost } = yield* StepContext;
              yield* addCost({ millicents: 4, providerId: "q" });
              return yield* Effect.never;
            }),
          ),
          step("bad", command(wait(1))),
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.as("all")),
    );
    const lab = await openLab(pluginOf({ id: "pairs", workflow: pair }));
    await lab.push("pairs", "run_pair");
    await lab.work("one", { workflows: [pair], queues });
    await lab.until("run_pair", "failed");
    expect(await lab.view("run_pair")).toMatchObject({ cost_millicents: 19, attempts: 1 });
    expect((await lab.entries("run_pair")).map(({ name, costMillicents, outcome }) => [name, costMillicents ?? 0, outcome?.ok]).sort()).toEqual([
      ["bad", 0, false],
      ["command", 15, undefined],
      ["own-code", 4, undefined],
    ]);
  }, 60_000);
});

describe("a step that is under way", () => {
  // @spec INV-WF-029
  it("is stopped when the run is cancelled, with its cost kept and nothing after it done", async () => {
    const did = join(tempDir(), "did");
    const long = workflow("long", { version: 1, input: Nothing }, () => Effect.andThen(step("film", endless(did, 30)), step("send", Effect.succeed("sent"))));
    const lab = await openLab(pluginOf({ id: "films", workflow: long }));
    await lab.push("films", "run_long");
    await lab.work("one", { workflows: [long], queues, shutdownGraceMs: 0 });
    await vi.waitFor(() => expect(linesOf(did)).toEqual(["up"]), { timeout: 20_000 });
    await lab.post("/v1/runs/run_long/cancel", { reason: "Changed our minds" });
    await lab.until("run_long", "cancelled");
    expect(await lab.view("run_long")).toMatchObject({ attempts: 1, cost_millicents: 30 });
    expect((await lab.entries("run_long")).map(({ name }) => name)).toEqual(["film"]);
    // The worker is free again.
    await lab.push("films", "run_after");
    await vi.waitFor(() => expect(linesOf(did)).toEqual(["up", "up"]), { timeout: 20_000 });
  }, 60_000);

  // @spec INV-WF-006, INV-WF-007
  it("is stopped when the lease is lost, and only the worker that has the run now can finish it", async () => {
    const did = join(tempDir(), "did");
    // The first try hangs; any later one ends.
    const once = node(
      `const did=process.argv[1];const first=!fs.existsSync(did);fs.appendFileSync(did,"up\\n");
       console.log(JSON.stringify({costMillicents:first?7:2,providerId:"p"}));if(first)setInterval(()=>{},1000)`,
      did,
    );
    const film = workflow("film", { version: 1, input: Nothing }, () =>
      Effect.gen(function* () {
        yield* step("plan", Effect.succeed("a plan"));
        yield* step("shoot", command(once));
        return yield* step("cut", Effect.succeed("done"));
      }),
    );
    const lab = await openLab(pluginOf({ id: "films", workflow: film }));
    await lab.push("films", "run_film");
    await lab.work("one", { workflows: [film], queues });
    await vi.waitFor(() => expect(linesOf(did)).toEqual(["up"]), { timeout: 20_000 });
    await lab.work("two", { workflows: [film], queues });
    // Worker one takes nothing new, or it could be the one to get the run again.
    await lab.post(`/v1/workers/${(await lab.view("run_film")).leased_by_worker}/drain`, {});
    // Worker one renews all the time, so the lease may need to run out more than once before it is taken back.
    await vi.waitFor(async () => {
      if ((await lab.view("run_film")).attempts === 1) await lab.lapse("run_film");
      expect((await lab.view("run_film")).attempts).toBe(2);
    }, { timeout: 20_000 });
    await lab.until("run_film", "passed");
    expect(linesOf(did)).toEqual(["up", "up"]);
    const entries = await lab.entries("run_film");
    expect(entries.map(({ name, attempt, workerId }) => [name, attempt, workerId?.split("-").at(-1)])).toEqual([
      ["plan", 1, "one"],
      ["shoot", 2, "two"],
      ["cut", 2, "two"],
    ]);
    // The first worker's cost arrives when it notices.
    await vi.waitFor(async () => expect((await lab.view("run_film")).cost_millicents).toBe(9), { timeout: 20_000 });
  }, 60_000);
});

describe("a control plane that goes away", () => {
  /** A run whose second step is under way while the control plane stops, ends, and comes back at the same address. */
  const away = async () => {
    const did = join(tempDir(), "did");
    const go = join(tempDir(), "go");
    const noted = (name: string, until: string) =>
      step(name, command(node(`fs.appendFileSync(process.argv[1],"${name}\\n");const t=setInterval(()=>{if(fs.existsSync(process.argv[2]))clearInterval(t)},20)`, did, until)));
    const film = workflow("film", { version: 1, input: Nothing }, () => Effect.andThen(noted("plan", "/"), Effect.andThen(noted("shoot", go), noted("cut", "/"))));
    const verticals = pluginOf({ id: "films", workflow: film });
    const lab = await openLab(verticals);
    await lab.push("films", "run_film");
    await lab.work("one", { workflows: [film], queues });
    await vi.waitFor(() => expect(linesOf(did)).toEqual(["plan", "shoot"]), { timeout: 20_000 });
    await lab.close();
    const back = () => openLab(verticals, { dir: lab.dir, port: Number(new URL(lab.base).port) });
    return { did, letGo: () => writeFileSync(go, ""), back };
  };

  // @spec INV-DISPATCH-067
  it("leaves the run under way alone when it is back before the lease has run out: nothing is repeated, and no try is used", async () => {
    const { did, letGo, back } = await away();
    letGo();
    await sleep(1_500);
    const lab = await back();
    await lab.until("run_film", "passed");
    expect(linesOf(did)).toEqual(["plan", "shoot", "cut"]);
    expect(await lab.view("run_film")).toMatchObject({ attempts: 1 });
  }, 60_000);

  // @spec INV-DISPATCH-067
  it("takes the run back when the lease has run out by then, and the run goes on from its last finished step", async () => {
    const { did, letGo, back } = await away();
    const lab = await back();
    await lab.lapse("run_film");
    await vi.waitFor(() => expect(linesOf(did)).toEqual(["plan", "shoot", "shoot"]), { timeout: 20_000 });
    letGo();
    await lab.until("run_film", "passed");
    expect(linesOf(did)).toEqual(["plan", "shoot", "shoot", "cut"]);
    expect((await lab.entries("run_film")).map(({ name, attempt }) => [name, attempt])).toEqual([["plan", 1], ["shoot", 2], ["cut", 2]]);
  }, 60_000);
});

describe("a second worker under the name of one that runs", () => {
  // @spec INV-DISPATCH-050
  it("ends and says what to do, while the first one goes on with its run", async () => {
    const did = join(tempDir(), "did");
    const go = join(tempDir(), "go");
    const film = workflow("film", { version: 1, input: Nothing }, () =>
      step("shoot", command(node(`fs.appendFileSync(process.argv[1],"up\\n");const t=setInterval(()=>{if(fs.existsSync(process.argv[2]))clearInterval(t)},20)`, did, go))),
    );
    const lab = await openLab(pluginOf({ id: "films", workflow: film }));
    await lab.push("films", "run_film");
    await lab.work("one", { workflows: [film], queues });
    await vi.waitFor(() => expect(linesOf(did)).toEqual(["up"]), { timeout: 20_000 });
    await expect(lab.work("one", { workflows: [film], queues })).rejects.toThrow("give this one a name of its own");
    writeFileSync(go, "");
    await lab.until("run_film", "passed");
    expect(linesOf(did)).toEqual(["up"]);
    expect(await lab.view("run_film")).toMatchObject({ attempts: 1 });
  }, 60_000);
});

describe("a workflow that changes", () => {
  // @spec INV-DUR-006, INV-WF-024
  it("carries runs under way to their end with the version they began with", async () => {
    const asked = fakeClaude(`return "Text";`);
    const noteV1 = workflow("note", { version: 1, input: Nothing }, () =>
      Effect.gen(function* () {
        yield* agent("write", { prompt: "Write" });
        yield* humanReview("approve");
        return yield* step("send-by-post", Effect.succeed("posted"));
      }),
    );
    const note = workflow("note", { version: 2, input: Nothing }, () => step("send-by-mail", Effect.succeed("mailed")));

    const before = await openLab(pluginOf({ id: "notes", workflow: noteV1 }));
    await before.push("notes", "run_old");
    const worker = await before.work("one", { workflows: [noteV1], queues });
    await before.until("run_old", "waiting-human-review");
    await Effect.runPromise(Fiber.interrupt(worker));
    await before.close();

    const lab = await openLab(pluginOf({ id: "notes", workflow: note, previousWorkflows: [noteV1] }), { dir: before.dir });
    await lab.push("notes", "run_new");
    await lab.review("run_old", { decision: "approved" });
    const forgetful = await lab.work("one", { workflows: [note], queues });
    await lab.until("run_new", "passed");
    expect((await lab.entries("run_new")).map(({ name }) => name)).toEqual(["send-by-mail"]);
    // A worker without version 1 is not given the old run.
    expect(await lab.view("run_old")).toMatchObject({ status: "queued", attempts: 1 });
    await Effect.runPromise(Fiber.interrupt(forgetful));

    await lab.work("one", { workflows: [note, noteV1], queues });
    await lab.until("run_old", "passed");
    expect((await lab.entries("run_old")).map(({ name }) => name)).toEqual(["write", "approve", "send-by-post"]);
    expect(linesOf(asked)).toHaveLength(1);
  }, 60_000);

  // The attempt that the worker has under way and the one it is given have the same number then.
  // @spec INV-DISPATCH-077
  it("is not done twice at once when an older database is put back while the worker runs", async () => {
    const did = join(tempDir(), "did");
    const film = workflow("film", { version: 1, input: Nothing }, () =>
      step(
        "render",
        command(
          node(
            `const did=process.argv[1];const others=fs.existsSync(did)?fs.readFileSync(did,"utf8").trim().split("\\n").map(Number):[];
             const isUp=(pid)=>{try{process.kill(pid,0);return true}catch{return false}};
             fs.appendFileSync(did,process.pid+"\\n");
             console.log(JSON.stringify({costMillicents:40,providerId:"p",beside:others.filter(isUp).length}));
             if(others.length===0)setInterval(()=>{},1000)`,
            did,
          ),
        ),
      ),
    );
    const verticals = pluginOf({ id: "films", workflow: film });
    const config = "[retry]\nmax_attempts = 1\n";
    const { dir, base, push, close } = await openLab(verticals, { config });
    const again = () => openLab(verticals, { dir, port: Number(new URL(base).port), config });
    await push("films", "run_film");
    await close();
    const [database, backup] = [join(dir, "control-plane.db"), join(dir, "backup.db")];
    copyFileSync(database, backup);
    const before = await again();
    // Seldom, as on a real machine: a renewal could tell it that the run is not its own before it claims it again.
    await before.work("one", { workflows: [film], queues: { agent: 2 }, leaseRenewIntervalMs: 60_000 });
    await vi.waitFor(() => expect(linesOf(did)).toHaveLength(1), { timeout: 20_000 });
    await before.close();
    copyFileSync(backup, database);
    const lab = await again();
    await lab.until("run_film", "passed");
    expect((await lab.entry("run_film", "render")).outcome).toEqual({ ok: true, value: '{"costMillicents":40,"providerId":"p","beside":0}' });
    expect(await lab.view("run_film")).toMatchObject({ cost_millicents: 80 });
  }, 60_000);

  // @spec INV-DISPATCH-075 INV-DISPATCH-076
  it.each(["claim", "open-run", "finish-step"])("goes on with a newer worker, and loses no try and no money, when an older one cannot read the answer to %s", async (operation) => {
    const did = join(tempDir(), "did");
    const film = workflow("film", { version: 1, input: Nothing }, () =>
      step("render", command(node(`fs.appendFileSync(process.argv[1],"x\\n");console.log(JSON.stringify({costMillicents:40,providerId:"p"}))`, did))),
    );
    const lab = await openLab(pluginOf({ id: "films", workflow: film }), { config: "[retry]\nmax_attempts = 1\n" });
    const real = globalThis.fetch;
    interceptFetch((url, init) =>
      url.includes("-old/") && url.endsWith(`/${operation}`)
        ? real(url, init).then(async (answer) => {
            const text = await answer.text();
            return new Response(text.includes('"job":null') ? text : text.replaceAll(/"(title|entry|finished|next)":/g, '"$1":[7],"was":'), { status: answer.status });
          })
        : undefined,
    );
    await lab.push("films", "run_film");
    const old = await lab.work("old", { workflows: [film], queues: { agent: 1 } });
    expect(await Effect.runPromise(Effect.flip(Fiber.join(old)))).toMatchObject({ reason: "outdated" });
    await lab.work("new", { workflows: [film], queues: { agent: 1 } });
    await lab.until("run_film", "passed");
    expect(await lab.view("run_film")).toMatchObject({ cost_millicents: 40 });
    expect(linesOf(did)).toHaveLength(1);
  }, 60_000);
});
