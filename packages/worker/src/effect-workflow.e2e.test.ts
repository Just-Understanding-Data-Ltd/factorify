import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Agent, AgentThreadSchema, askAgent, askJudge, ArtifactSchema, command, defineFactory, ForReview, Needs, publishFile, Reviewed, RunContext, StepError, Verdict, Version } from "@factorify/sdk";
import { tempDir } from "@factorify/testing/testing";
import { Context, Duration, Effect, Fiber, Layer, Schema } from "effect";
import { Activity, DurableClock, DurableDeferred, Workflow } from "effect/workflow";
import { describe, expect, it, vi } from "vitest";
import { loadWorkflows } from "./plugin-workflows";
import { fakeClaude, linesOf, node, openLab, pluginOf } from "./testing";

class Refused extends Schema.TaggedError<Refused>()("Refused", { code: Schema.Number }) {}
/** A service of the author's own, built by their layer. */
class Library extends Context.Service<Library, { readonly find: (topic: string) => Effect.Effect<string> }>()("@factorify/worker/effect-workflow.e2e.test/Library") {}

describe("a workflow of effect/workflow, end to end", () => {
  it("goes through two machines, an agent, a judge, a clock, a signal, two child runs and a reviewer who sends it back once", async () => {
    const asked = fakeClaude(`return asked.includes("sent back") ? "Second draft" : "First draft";`);
    const did = join(tempDir(), "did");
    const Writer = Agent("writer");

    const Clip = Workflow.make("clip", { payload: { scene: Schema.Number }, success: Schema.String, error: Refused, idempotencyKey: ({ scene }) => `scene-${scene}` });
    const clips = defineFactory({
      workflow: Clip,
      layer: Clip.toLayer(({ scene }) => (scene === 1 ? Effect.succeed("clip one") : new Refused({ code: scene }))),
    });

    const Music = DurableDeferred.make("music", { success: Schema.Struct({ by: Schema.String }) });
    const Approval = DurableDeferred.make("approve", { success: Reviewed });
    const Film = Workflow.make("film", { payload: { topic: Schema.String }, success: ArtifactSchema, error: Schema.Union([StepError, Refused]), idempotencyKey: ({ topic }) => topic }).annotate(Version, 2);
    const FilmLive = Film.toLayer(
      Effect.fnUntraced(function* ({ topic }, executionId) {
        const library = yield* Library;
        const { title } = yield* RunContext;
        const facts = yield* Activity.make({ name: "facts", success: Schema.String, execute: library.find(topic) });
        const { by } = yield* DurableDeferred.await(Music);
        const draft = yield* Activity.make({
          name: "draft",
          success: Schema.Struct({ value: Schema.String, thread: AgentThreadSchema }),
          error: StepError,
          execute: askAgent({ agent: Writer, prompt: `Write "${title}" with: ${facts}` }),
        }).annotate(Needs, [Writer]);
        const verdict = yield* Activity.make({ name: "check", success: Verdict, error: StepError, execute: askJudge({ handler: command(node("console.log(JSON.stringify({score:91}))")) }) });
        yield* DurableClock.sleep({ name: "settle", duration: "200 millis" });
        const refused = Clip.execute({ scene: 402 }).pipe(Effect.catchTag("Refused", ({ code }) => Effect.succeed(`refused ${code}`)));
        const [first, second] = yield* Effect.all([Clip.execute({ scene: 1 }), refused], { concurrency: 2 });
        const film = yield* Activity.make({
          name: "shoot",
          success: ArtifactSchema,
          error: StepError,
          execute: Effect.gen(function* () {
            yield* command(node("fs.writeFileSync('film.md',process.argv[1]);fs.appendFileSync(process.argv[2],'shot\\n')", [draft.value, first, second, by, executionId].join(", "), did));
            return yield* publishFile("film.md");
          }),
        }).annotate(Needs, ["gpu"]);
        yield* DurableDeferred.await(Approval).pipe(Effect.provideService(ForReview, { rewindTo: "draft", show: { score: verdict.score } }));
        return film;
      }),
    );
    const built: Array<string> = [];
    const LibraryLive = Layer.effect(
      Library,
      Effect.acquireRelease(
        Effect.sync(() => {
          built.push("open");
          return { find: (topic: string) => Effect.succeed(`Facts on ${topic}`) };
        }),
        () => Effect.sync(() => built.push("closed")),
      ),
    );
    const films = defineFactory({ workflow: Film, id: "films", layer: Layer.provide(FilmLive, LibraryLive), agents: [Writer] });

    const lab = await openLab(pluginOf({ id: "films", workflow: films.workflow }, { id: "clip", workflow: clips.workflow }));
    await lab.push("films", "run_film", { topic: "tides" }, "Tides");
    const workflows = [films.workflow, clips.workflow];
    const desk = await lab.work("desk", { workflows, queues: { agent: 1 } });
    await lab.until("run_film", "sleeping");
    await lab.signal("run_film", "music", { by: "ann" });
    await vi.waitFor(async () => expect(await lab.journal("run_film")).toContain("clip/scene-402: failed"), { timeout: 20_000 });
    // Nobody here has a gpu, so the run waits for a machine that does.
    await lab.until("run_film", "queued");
    expect(linesOf(did)).toEqual([]);
    await lab.work("studio", { workflows, queues: { gpu: 1 } });

    await lab.until("run_film", "waiting-human-review");
    await lab.review("run_film", { decision: "rewind", note: "More salt", rewindToStage: "draft" });
    await vi.waitFor(() => expect(linesOf(asked)).toHaveLength(2), { timeout: 20_000 });
    await lab.until("run_film", "waiting-human-review");
    await lab.review("run_film", { decision: "approved" });
    await lab.until("run_film", "passed");

    expect(linesOf(asked)[0]).toContain('Write \\"Tides\\" with: Facts on tides');
    expect(linesOf(asked)[1]).toMatch(/First draft.*sent back.*More salt/);
    expect(linesOf(did)).toEqual(["shot", "shot"]);
    const { artifact } = await lab.entry("run_film", "shoot");
    expect(await lab.download("run_film", artifact?.sha256 ?? "")).toBe("Second draft, clip one, refused 402, ann, run_film");
    expect(await lab.entry("run_film", "check")).toMatchObject({ status: "completed", score: 91 });
    // Each worker built the layer once, for all the attempts it carried out, and closes it when it stops.
    expect(built).toEqual(["open", "open"]);
    await Effect.runPromise(Fiber.interrupt(desk));
    expect(built).toEqual(["open", "open", "closed"]);
  }, 60_000);

  // @spec INV-WF-163
  it("goes in as somebody already has it, with activities that are tried again, sleep and carry out other workflows", async () => {
    const did: Array<string> = [];
    const does = (what: string) => Effect.sync(() => void did.push(what));

    // Theirs: only Effect's.
    const Invoice = Workflow.make("Invoice", { payload: { nth: Schema.Int }, success: Schema.Int, idempotencyKey: ({ nth }) => `${nth}` });
    const InvoiceLive = Invoice.toLayer(({ nth }) => Effect.as(does(`invoice ${nth}`), nth * 10));
    const Answered = DurableDeferred.make("Customer Answered", { success: Schema.String });
    const Welcome = Workflow.make("Welcome Email", { payload: { to: Schema.String }, success: Schema.String, error: Refused, idempotencyKey: ({ to }) => to });
    const WelcomeLive = Welcome.toLayer(
      Effect.fnUntraced(function* ({ to }) {
        yield* Activity.make({
          name: "Send Email",
          error: Refused,
          execute: Effect.gen(function* () {
            const attempt = yield* Activity.CurrentAttempt;
            yield* does(`email ${attempt} to ${to}`);
            if (attempt < 3) return yield* new Refused({ code: 503 });
          }),
        }).pipe(Activity.retry({ times: 3 }));
        yield* Activity.make({
          name: "Wait For Delivery",
          execute: Effect.andThen(DurableClock.sleep({ name: "Some sleep", duration: "200 millis", inMemoryThreshold: Duration.zero }), does("delivered")),
        });
        const totals = yield* Activity.make({
          name: "Invoices",
          success: Schema.Array(Schema.Int),
          execute: Effect.forEach([1, 2], (nth) => Invoice.execute({ nth }), { concurrency: "unbounded" }),
        });
        const answer = yield* DurableDeferred.await(Answered);
        return `${answer} for ${totals.join(" and ")}`;
      }),
    );

    // Ours. The factory of the invoices has an id of its own, which their parent knows nothing of.
    const welcome = defineFactory({ id: "welcome", workflow: Welcome, layer: WelcomeLive });
    const invoice = defineFactory({ id: "invoice", workflow: Invoice, layer: InvoiceLive });
    const lab = await openLab(pluginOf({ id: "welcome", workflow: welcome.workflow }, { id: "invoice", workflow: invoice.workflow }));
    await lab.push("welcome", "run_welcome", { to: "ann" });
    await lab.work("desk", { workflows: [welcome.workflow, invoice.workflow], queues: { agent: 1 } });
    await vi.waitFor(async () => expect(await lab.journal("run_welcome")).toContain("Invoices: completed"), { timeout: 20_000 });
    await lab.signal("run_welcome", "Customer Answered", "Thanks");
    await lab.until("run_welcome", "passed");
    expect([...did].sort()).toEqual(["delivered", "email 1 to ann", "email 2 to ann", "email 3 to ann", "invoice 1", "invoice 2"]);
    // Sorted, because children that start side by side have no order.
    expect([...(await lab.journal("run_welcome"))].sort()).toEqual([
      "Customer Answered: completed",
      "Invoices##Invoice/1: completed",
      "Invoices##Invoice/2: completed",
      "Invoices: completed",
      "Send Email#2: failed",
      "Send Email#3: completed",
      "Send Email: failed",
      "Wait For Delivery##DurableClock/Some sleep: completed",
      "Wait For Delivery: completed",
    ]);
  }, 60_000);

  // @spec INV-WF-160
  it("waits, and says why, while no worker can build its layer, and is taken once one can. The other workflows are carried out", async () => {
    const make = (name: string) => Workflow.make(name, { payload: {}, success: Schema.String, idempotencyKey: () => "one" });
    const [Works, Lacks] = [make("works"), make("lacks")];
    const code = () => Effect.flatMap(Library, ({ find }) => find("tides"));
    const good = Layer.succeed(Library, { find: (topic) => Effect.succeed(`Facts on ${topic}`) });
    let isUp = false;
    const works = defineFactory({ workflow: Works, layer: Layer.provide(Works.toLayer(code), good) });
    const lacks = defineFactory({ workflow: Lacks, layer: Layer.provide(Lacks.toLayer(code), Layer.effect(Library, Effect.suspend(() => (isUp ? Effect.succeed({ find: () => Effect.succeed("Up again") }) : Effect.fail(new Refused({ code: 503 })))))) });
    const lab = await openLab(pluginOf({ id: "works", workflow: works.workflow }, { id: "lacks", workflow: lacks.workflow }));
    await lab.push("lacks", "run_lacks");
    await lab.push("works", "run_works");
    await lab.work("one", { workflows: [lacks.workflow, works.workflow], queues: { agent: 1 } });
    await lab.until("run_works", "passed");
    expect(await lab.view("run_lacks")).toMatchObject({ status: "queued", attempts: 0 });
    expect(await lab.diagnosis("run_lacks")).toMatch(/has lacks@1, but cannot carry it out now. The layer of lacks@1 could not be built: Refused/);
    isUp = true;
    await lab.until("run_lacks", "passed");
  }, 60_000);

  it("is loaded from a vertical by the control plane, as data, and by a worker, with its layer: the example", async () => {
    const criteria = ["fact_accuracy", "reader_clarity", "zero_slop"].map((id) => ({ id, score: 90, passed: true, evidence: "" }));
    const asked = fakeClaude(`
      if (asked.startsWith("List the facts")) return JSON.stringify({ facts: ["Water is lazy"] });
      return asked.startsWith("Judge the article") ? ${JSON.stringify(JSON.stringify({ criteria }))} : "An article";
    `);
    const folder = tempDir();
    mkdirSync(join(folder, "example"));
    const from = (path: string) => JSON.stringify(fileURLToPath(new URL(`../../../${path}`, import.meta.url)));
    writeFileSync(
      join(folder, "example", "index.ts"),
      `export { default } from ${from("verticals/example/index.ts")};\n`,
    );
    const lab = await openLab(folder);
    const { workflows, problems } = await Effect.runPromise(loadWorkflows(folder));
    expect(problems).toEqual([]);
    expect(workflows.map(({ name, version }) => `${name}@${version}`)).toEqual(["example-article@3", "example-article@2", "example-article@1"]);
    await lab.push("example-editorial", "run_article", { audience: "anglers" }, "Why rivers bend");
    await lab.work("desk", { workflows, queues: { agent: 1 } });
    await lab.until("run_article", "waiting-human-review");
    await lab.review("run_article", { decision: "approved" });
    await lab.until("run_article", "passed");
    expect(await lab.journal("run_article")).toEqual(["research: completed", "draft-1: completed", "eval-1: completed", "human-review: completed", "publish: completed"]);
    expect(linesOf(asked)[1]).toMatch(/300-word article for anglers titled .*Why rivers bend.*Water is lazy/);
  }, 60_000);
});
