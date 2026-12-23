/** GEPA from runs that went wrong to an arm that does better, on a real control plane with a real worker. */
import { readJson } from "@factorify/control-plane/testing";
import { Agent, agent, humanReview, judge, publishRef, step, workflow } from "@factorify/sdk";
import { Effect, Schema } from "effect";
import { describe, expect, it, vi } from "vitest";
import { fakeClaude, linesOf, openLab, pluginOf } from "./testing";

const Bandits = Schema.Struct({
  arms: Schema.Array(Schema.Struct({ id: Schema.String, slug: Schema.String, status: Schema.String, parent_arm_id: Schema.NullOr(Schema.String), trials: Schema.Number })),
});
const Asked = Schema.Struct({ runId: Schema.String, notice: Schema.NullOr(Schema.String) });
const Proposal = Schema.Struct({ status: Schema.String, parentArmId: Schema.String });

const Writer = Agent("writer", { instructions: "Write in Markdown." });
const Critic = Agent("critic");
/** A draft, and a judge that only passes one that leads with its point. */
const note = workflow("note", { version: 1, input: Schema.Struct({ topic: Schema.String }) }, ({ topic }) =>
  Effect.gen(function* () {
    const draft = yield* agent("draft", { agent: Writer, prompt: `Write about ${topic}` });
    yield* judge("check", { agent: Critic, by: "criterion", prompt: `Judge this: ${draft.value}` });
    return draft.value;
  }),
);

const criteria = [
  { id: "lead", label: "Leads with its point", weight: 1, hardBlocker: true },
  { id: "short", label: "Is short", weight: 1, hardBlocker: false },
];

describe("GEPA, end to end", () => {
  // @spec INV-GEPA-001, INV-GEPA-002, INV-GEPA-003
  it("learns from runs that went wrong, proposes a candidate, and the next run gets its instructions once it is active", async () => {
    const asked = fakeClaude(`
      if (asked.includes("You improve the instructions")) return JSON.stringify({ diagnosis: "The point comes last", instructions: "Write in Markdown. Lead with the point." });
      if (asked.includes("Judge this")) {
        const passed = asked.includes("Point first");
        return JSON.stringify({ criteria: [{ id: "lead", score: passed ? 95 : 90, passed, evidence: passed ? "It does" : "The point comes last" }, { id: "short", score: 95, passed: true, evidence: "" }] });
      }
      return asked.includes("Lead with the point") ? "Point first" : "Point last";
    `);
    const lab = await openLab(pluginOf({ id: "notes", workflow: note, approvalMode: "auto_approve", agents: [Writer, Critic], criteria, improve: { agents: ["writer"], keep: ["Never name a source"] } }), {
      config: "[retry]\ninitial_interval_sec = 0\n\n[gepa]\nenabled = true\n",
    });
    const arms = async () => (await readJson(fetch(`${lab.base}/v1/bandits?factoryId=notes`), Bandits)).arms;
    await lab.post("/v1/bandits/arms", { factoryId: "notes", slug: "plain", configJson: "{}" });
    // The worker is given the vertical's own workflow and nothing else.
    await lab.work("desk", { workflows: [note], queues: { agent: 1 } });
    await lab.push("notes", "run_one", { topic: "tides" });
    await lab.until("run_one", "failed");

    const { runId, notice } = await readJson(
      fetch(`${lab.base}/v1/proposals`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ factoryId: "notes" }) }),
      Asked,
    );
    expect(notice).toBeNull();
    await lab.until(runId, "passed");
    await vi.waitFor(async () => expect(await arms()).toHaveLength(2), { timeout: 20_000 });
    const all = await arms();
    const plain = all.find(({ slug }) => slug === "plain");
    const candidate = all.find(({ slug }) => slug !== "plain");
    expect(plain).toMatchObject({ status: "active", trials: 1 });
    expect(candidate).toMatchObject({ status: "candidate", parent_arm_id: plain?.id, trials: 0 });
    const question = linesOf(asked).find((line) => line.includes("You improve the instructions"));
    // The score was high enough: a hard blocker turned it down.
    for (const part of ["Write in Markdown.", "Never name a source", "Leads with its point", "stopped by a hard blocker", "lead (90): The point comes last", "Point last"]) expect(question).toContain(part);

    // Nobody uses it yet.
    await lab.push("notes", "run_two", { topic: "moons" });
    await lab.until("run_two", "failed");

    await lab.post(`/v1/bandits/${candidate?.id}/status`, { status: "active" });
    await lab.post(`/v1/bandits/${plain?.id}/status`, { status: "retired" });
    await lab.push("notes", "run_three", { topic: "stars" });
    await lab.until("run_three", "passed");
    expect(linesOf(asked).find((line) => line.includes("Write about stars"))).toContain("Lead with the point.");
    expect((await arms()).find(({ id }) => id === candidate?.id)).toMatchObject({ trials: 1 });
  }, 60_000);

  // @spec INV-GEPA-014, INV-GEPA-018, INV-WF-066
  it("learns from what became of posts that a person had approved, and writes the next one by it", async () => {
    const asked = fakeClaude(`
      if (asked.includes("You improve the instructions")) return JSON.stringify({ diagnosis: "Nobody reads on", instructions: "Write in Markdown. Open with a question." });
      return (asked.includes("Open with a question") ? "Why? " : "") + "All about " + /Write about (\\w+)/.exec(asked)[1];
    `);
    const post = workflow("post", { version: 1, input: Schema.Struct({ topic: Schema.String }) }, ({ topic }) =>
      Effect.gen(function* () {
        const draft = yield* agent("draft", { agent: Writer, prompt: `Write about ${topic}` });
        yield* humanReview("approve");
        yield* step("publish", Effect.suspend(() => Effect.as(publishRef({ system: "cms", kind: "post", externalId: topic, publishedAt: new Date().toISOString() }), topic)));
        return draft.value;
      }),
    );
    const factory = {
      id: "posts",
      workflow: post,
      agents: [Writer],
      reward: { scoreWeight: 0, metrics: [{ metric: "read_to_end", weight: 1 }] },
      improve: { agents: ["writer"], learnFrom: { by: "reward", minRuns: 4, worst: 0.25, best: 0.25 } },
    } as const;
    const lab = await openLab(pluginOf(factory), { config: "[retry]\ninitial_interval_sec = 0\n\n[gepa]\nenabled = true\n" });
    await lab.post("/v1/bandits/arms", { factoryId: "posts", slug: "plain", configJson: "{}" });
    await lab.work("desk", { workflows: [post], queues: { agent: 1 } });
    const published = async (topic: string) => {
      await lab.push("posts", `run_${topic}`, { topic });
      await lab.until(`run_${topic}`, "waiting-human-review");
      await lab.review(`run_${topic}`, { decision: "approved" });
      await lab.until(`run_${topic}`, "passed");
    };
    const readToEnd = { tides: 41, moons: 9, stars: 88, winds: 47 };
    for (const topic of Object.keys(readToEnd)) await published(topic);
    // The other system knows its posts, not our runs.
    for (const [externalId, value] of Object.entries(readToEnd)) await lab.post("/v1/metrics", { ref: { system: "cms", kind: "post", externalId }, metricKey: "read_to_end", value, unit: "percent", source: "api" });

    const { proposalId } = await readJson(
      fetch(`${lab.base}/v1/proposals`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ factoryId: "posts" }) }),
      Schema.Struct({ proposalId: Schema.String }),
    );
    const proposal = () => readJson(fetch(`${lab.base}/v1/proposals/${proposalId}`), Proposal);
    await vi.waitFor(async () => expect(await proposal()).toMatchObject({ status: "awaiting_decision" }), { timeout: 20_000 });
    const question = linesOf(asked).find((line) => line.includes("You improve the instructions"));
    for (const part of ["All about moons", "read_to_end 9 (median 44)", "All about stars", "read_to_end 88 (median 44)"]) expect(question).toContain(part);
    for (const part of ["All about tides", "All about winds"]) expect(question).not.toContain(part);

    await lab.post(`/v1/proposals/${proposalId}/decide`, { decision: "activate" });
    await lab.post(`/v1/bandits/${(await proposal()).parentArmId}/status`, { status: "retired" });
    await published("rains");
    expect(await lab.entry("run_rains", "draft")).toMatchObject({ outcome: { ok: true, value: { value: "Why? All about rains" } } });
  }, 60_000);
});
