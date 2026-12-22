import { createHash } from "node:crypto";
import { join } from "node:path";
import { Agent, agent, ArtifactSchema, command, humanReview, judge, publishFile, step, workflow } from "@tx-agent-kit/sdk";
import { Effect, Fiber, Schema } from "effect";
import { describe, expect, it, vi } from "vitest";
import { e2e, linesOf, node } from "./testing";

const { tempDir, pluginOf, openLab, fakeClaude } = e2e();

const Topic = Schema.Struct({ topic: Schema.String });

describe("a typed workflow, end to end", () => {
  // @spec INV-WF-021, INV-WF-026
  it("goes through two machines, an agent, a judge and a reviewer who sends it back once", async () => {
    const asked = fakeClaude(`return asked.includes("sent back") ? "Second draft" : "First draft";`);
    const film = workflow("film", { version: 1, input: Topic }, ({ topic }) =>
      Effect.gen(function* () {
        const facts = yield* step("facts", command(node("console.log('Facts on '+process.argv[1])", topic)));
        const draft = yield* agent("draft", { prompt: `Write with: ${facts}` });
        const verdict = yield* judge("check", { handler: command(node("console.log(JSON.stringify({score:91}))")) });
        const clip = yield* step(
          "shoot",
          { needs: ["gpu"], success: ArtifactSchema },
          Effect.gen(function* () {
            yield* command(node("fs.writeFileSync('clip.md',process.argv[1]);console.log(JSON.stringify({costMillicents:25,providerId:'camera'}))", draft.value));
            return yield* publishFile("clip.md");
          }),
        );
        yield* humanReview("approve", { rewindTo: "draft", show: { score: verdict.score } });
        return clip;
      }),
    );
    const lab = await openLab(pluginOf({ id: "films", workflow: film }));
    await lab.push("films", "run_film", { topic: "tides" });
    await lab.work("desk", { workflows: [film], queues: { agent: 1 } });
    await vi.waitFor(async () => expect(await lab.journal("run_film")).toContain("check: completed"), { timeout: 20_000 });
    // Nobody here has a gpu, so the run waits for a machine that does.
    await lab.until("run_film", "queued");
    await lab.work("studio", { workflows: [film], queues: { gpu: 1 } });

    await lab.until("run_film", "waiting-human-review");
    await lab.review("run_film", { decision: "rewind", note: "More salt", rewindToStage: "draft" });
    await vi.waitFor(() => expect(linesOf(asked)).toHaveLength(2), { timeout: 20_000 });
    await lab.until("run_film", "waiting-human-review");
    await lab.review("run_film", { decision: "approved" });
    await lab.until("run_film", "passed");

    expect(linesOf(asked)[0]).toContain("Write with: Facts on tides");
    expect(linesOf(asked)[1]).toMatch(/First draft.*sent back.*More salt/);
    // Both shoots were paid for.
    expect((await lab.view("run_film")).cost_millicents).toBe(50);
    expect(await lab.download("run_film", createHash("sha256").update("Second draft").digest("hex"))).toBe("Second draft");
  }, 60_000);

  it("is carried on by another worker after its own was stopped, without repeating what was finished", async () => {
    const did = join(tempDir(), "did");
    const note = (word: string, waitMs = 0) => command(node(`fs.appendFileSync(process.argv[1],process.argv[2]+"\\n");setTimeout(()=>console.log(process.argv[2]),${waitMs})`, did, word));
    const relay = workflow("relay", { version: 1, input: Topic }, () =>
      Effect.gen(function* () {
        const first = yield* step("first", note("first"));
        const second = yield* step("second", note("second", 1_500));
        return `${first}+${second}`;
      }),
    );
    const lab = await openLab(pluginOf({ id: "relays", workflow: relay }));
    await lab.push("relays", "run_relay", { topic: "x" });
    const one = await lab.work("one", { workflows: [relay], queues: { agent: 1 }, shutdownGraceMs: 0 });
    await vi.waitFor(() => expect(linesOf(did)).toEqual(["first", "second"]), { timeout: 20_000 });
    await Effect.runPromise(Fiber.interrupt(one));
    expect((await lab.view("run_relay")).status).toBe("queued");
    await lab.work("two", { workflows: [relay], queues: { agent: 1 } });
    await lab.until("run_relay", "passed");
    expect(linesOf(did)).toEqual(["first", "second", "second"]);
  }, 60_000);

  // @spec INV-WF-026, INV-WF-036
  it("takes an agent's step to a worker that has the agent, and a second step carries on its conversation", async () => {
    const asked = fakeClaude(`return "Answer " + (n + 1);`);
    const Writer = Agent("writer", { instanceId: "claude-b", model: "opus" });
    const letter = workflow("letter", { version: 1, input: Topic }, ({ topic }) =>
      Effect.gen(function* () {
        const draft = yield* agent("draft", { agent: Writer, prompt: `Write about ${topic}` });
        const fixed = yield* agent("fix", { thread: draft.thread, prompt: "Shorten it" });
        return fixed.value;
      }),
    );
    const lab = await openLab(pluginOf({ id: "letters", workflow: letter }));
    await lab.push("letters", "run_letter", { topic: "tides" });
    await lab.work("one", { workflows: [letter], queues: { agent: 1 } });
    await vi.waitFor(async () => expect(await lab.view("run_letter")).toMatchObject({ status: "queued", leased_by_worker: null }));
    expect(linesOf(asked)).toEqual([]);
    // Set up while the worker runs.
    await lab.post("/v1/providers", { providerId: "claude-b", displayName: "Claude B", protocol: "claude-agent-rpc" });
    await lab.until("run_letter", "passed");
    expect((await lab.entry("run_letter", "fix")).outcome).toMatchObject({ value: { value: "Answer 2", thread: { agent: "writer", instanceId: "claude-b", model: "opus" } } });
    expect(linesOf(asked)).toEqual(['"Write about tides\\n"', '"Shorten it\\n"']);
  }, 60_000);

  // @spec INV-WF-028
  it("ends with the step's own words when a step fails for good", async () => {
    const broken = workflow("broken", { version: 1, input: Topic }, () => step("burn", command(node("console.error('no more ink');process.exit(3)"))));
    const lab = await openLab(pluginOf({ id: "fires", workflow: broken }));
    await lab.push("fires", "run_broken", { topic: "x" });
    await lab.work("one", { workflows: [broken], queues: { agent: 1 } });
    await vi.waitFor(async () => expect((await lab.view("run_broken")).last_error).toContain("no more ink"), { timeout: 20_000 });
    expect((await lab.view("run_broken")).attempts).toBe(1);
  }, 60_000);
});
