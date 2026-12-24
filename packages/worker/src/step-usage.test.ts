/** What the steps of runs used and held, from a real worker to a real control plane: what that keeps of it, and what it refuses by it. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "@effect/vitest";
import type { WorkerQueue } from "@factorify/application/control-plane/worker";
import { boot } from "@factorify/control-plane/testing";
import { fakeClaude } from "@factorify/provider-testing";
import { agent, command, step, StepError, workflow } from "@factorify/sdk";
import { runWorkflow } from "@factorify/sdk/engine";
import { interceptFetch, must, tempDir } from "@factorify/testing/testing";
import { Effect, Schema } from "effect";
import { makeControlPlaneClient } from "./client";
import { makeOwedSpendStore } from "./owed-spend";
import { makeQueueKeeper } from "./queue-keeper";
import { fakeCredential, node, registryWith } from "./testing";
import { runWorkflowAttempt } from "./workflow-run";

const Nothing = Schema.Struct({});
const CAPABILITIES = ["agent:openai-compat", "agent:claude"];
const RunRow = Schema.Struct({ status: Schema.String, last_error: Schema.NullOr(Schema.String), cost_millicents: Schema.Number });
const UsageRow = Schema.Struct({
  step: Schema.String,
  provider_id: Schema.String,
  model: Schema.NullOr(Schema.String),
  auth_mode: Schema.String,
  ok: Schema.Number,
  list_price_millicents: Schema.NullOr(Schema.Number),
  cache_read_tokens: Schema.NullOr(Schema.Number),
  output_tokens: Schema.NullOr(Schema.Number),
});

/** A control plane with these settings for spend, where runs are carried out one attempt at a time. */
const openShop = async (spend: string) => {
  const dir = tempDir();
  writeFileSync(join(dir, "config.toml"), `[retry]\ninitial_interval_sec = 0\n[spend]\nenforced = true\n${spend}\n`);
  const { srv, base } = await boot({ dir });
  return {
    srv,
    push: (runId: string) =>
      srv.queueAndon.pushBatch("default", { factoryId: "example-editorial", items: [{ runId, title: runId, payloadJson: JSON.stringify({ runId }) }] }),
    view: (runId: string) => Schema.decodeUnknownSync(RunRow)(srv.db.raw.prepare("SELECT status, last_error, cost_millicents FROM factory_runs WHERE id = ?").get(runId)),
    used: (runId: string) => Schema.decodeUnknownSync(Schema.Array(UsageRow))(srv.db.raw.prepare("SELECT * FROM step_usage WHERE run_id = ? ORDER BY rowid").all(runId)),
    /** The next attempt at the next run, by a worker that has never heard of either. */
    attempt: (workerId: string, carriedOut: typeof article, queues: ReadonlyArray<WorkerQueue> = []) => Effect.gen(function* () {
      const client = makeControlPlaneClient({ baseUrl: base, bearerToken: "", workerId });
      const capabilities = [...CAPABILITIES, ...queues.map(({ name }) => name)];
      yield* client.register({ hostSlug: workerId, name: workerId, capabilities, workflows: ["article@1"], maxConcurrency: 1 });
      const { job, spendLimits } = yield* client.claim({ available: capabilities });
      return yield* runWorkflowAttempt({
        run: must(job ?? undefined, "a run to claim"),
        registry: yield* Effect.promise(() => registryWith(carriedOut)),
        runWorkflow,
        client,
        runtime: {},
        queues: makeQueueKeeper(queues, { unlimited: CAPABILITIES }),
        signal: new AbortController().signal,
        spendLimits,
        owedSpend: makeOwedSpendStore(base, workerId),
        retryBaseMs: 1,
        onPlaced: () => undefined,
      });
    }),
  };
};

/** What is known of each step of a run that started or was stopped, in order. */
const StepEvent = Schema.Struct({ event_type: Schema.String, stage_id: Schema.String, payload_json: Schema.fromJsonString(Schema.JsonObject) });

/** A service that a key pays for. As most that speak OpenAI's protocol, it answers with tokens and names no price. */
const unpricedService = () => {
  const bought = { times: 0 };
  fakeCredential(() => ({ providerId: "openai-compat", authMode: "api_key", baseUrl: "http://gateway.test/v1", apiKey: "a-test-key" }));
  interceptFetch((url) => {
    if (!url.endsWith("/chat/completions")) return undefined;
    bought.times += 1;
    return new Response('data: {"choices":[{"delta":{"content":"Done"},"finish_reason":"stop"}],"usage":{"total_tokens":900000}}\n\ndata: [DONE]\n\n');
  });
  return bought;
};

const ask = (name: string) => agent(name, { instanceId: "openai-compat", model: "m", prompt: name });
const article = workflow("article", { version: 1, input: Nothing }, () => Effect.as(ask("draft"), "done"));

// @spec INV-DUR-071
describe("what a step used", { timeout: 30_000 }, () => {
  it.effect("is kept with its list price when a subscription paid for it, and costs a run under a cap nothing", () => Effect.gen(function* () {
    const bin = tempDir();
    const said = { type: "result", result: "Done", total_cost_usd: 0.02, usage: { output_tokens: 7 }, modelUsage: { "claude-sonnet-9": { cacheReadInputTokens: 60, outputTokens: 7 } } };
    fakeClaude(bin, ["cat > /dev/null", `echo '${JSON.stringify(said)}'`]);
    vi.stubEnv("PATH", `${bin}:${process.env["PATH"] ?? ""}`);
    fakeCredential(() => ({ providerId: "claude", authMode: "oauth" }));
    const asks = (name: string) => agent(name, { instanceId: "claude", prompt: name });
    const shop = yield* Effect.promise(() => openShop("per_run_max_millicents = 1000"));
    yield* shop.push("r1");
    yield* shop.attempt("w1", workflow("article", { version: 1, input: Nothing }, () => Effect.as(Effect.andThen(asks("draft"), asks("fix")), "done")));
    expect(shop.view("r1")).toEqual({ status: "passed", last_error: null, cost_millicents: 0 });
    const answer = { provider_id: "claude", model: "sonnet", auth_mode: "oauth", ok: 1, list_price_millicents: 2_000, cache_read_tokens: 60, output_tokens: 7 };
    expect(shop.used("r1")).toEqual([{ step: "draft", ...answer }, { step: "fix", ...answer }]);
  }));

  // It had to buy something, so nothing said is not the same as nothing spent.
  it.effect("is kept without a price when a program that was to buy something does not say what it paid", () => Effect.gen(function* () {
    const print = (text: string) => node(`process.stdout.write(process.argv[1])`, text);
    const shop = yield* Effect.promise(() => openShop(""));
    yield* shop.push("r1");
    const buys = Effect.all([
      step("silent", command(print("bought"), { spends: "voice-shop" })),
      step("priced", command(print('{"costMillicents":250}'), { spends: "voice-shop" })),
      step("free", command(print("made here"))),
    ]);
    yield* shop.attempt("w1", workflow("article", { version: 1, input: Nothing }, () => Effect.as(buys, "done")));
    expect(shop.view("r1")).toEqual({ status: "passed", last_error: null, cost_millicents: 250 });
    expect(shop.used("r1")).toEqual([
      { step: "silent", provider_id: "voice-shop", model: null, auth_mode: "unknown", ok: 1, list_price_millicents: null, cache_read_tokens: null, output_tokens: null },
    ]);
  }));
});

// @spec INV-DUR-073
describe("what a step held of its worker", { timeout: 30_000 }, () => {
  it.live("is what it needs and what that uses up there, with the time that it had run when it was stopped", () => Effect.gen(function* () {
    const shop = yield* Effect.promise(() => openShop(""));
    yield* shop.push("r1");
    const render = step("render", { needs: ["film", "agent:claude"] }, Effect.as(Effect.never, ""));
    const quick = step("quick", Effect.delay(Effect.succeed("quick"), 50));
    yield* shop.attempt("w1", workflow("article", { version: 1, input: Nothing }, () => Effect.as(Effect.raceFirst(render, quick), "done")), [
      { name: "film", slots: 1, resource: "gpu" },
      { name: "agent", slots: 2, resource: "provider" },
    ]);
    const events = yield* Schema.decodeUnknownEffect(Schema.Array(StepEvent))(
      shop.srv.db.raw.prepare("SELECT event_type, stage_id, payload_json FROM factory_events WHERE run_id = 'r1' AND event_type LIKE 'run_stage_%' ORDER BY rowid").all(),
    );
    expect(events.filter(({ event_type }) => event_type === "run_stage_started").map(({ stage_id, payload_json }) => [stage_id, payload_json])).toEqual([
      ["render", { kind: "step", attempt: 1, needs: '["film","agent:claude"]', resources: '["gpu","provider"]' }],
      ["quick", { kind: "step", attempt: 1, needs: "[]", resources: "[]" }],
    ]);
    const stopped = events.filter(({ event_type }) => event_type === "run_stage_stopped");
    expect(stopped).toMatchObject([{ stage_id: "render", payload_json: { attempt: 1, costMillicents: 0 } }]);
    expect(stopped[0]?.payload_json["durationMs"]).toBeGreaterThan(0);
  }));
});

// @spec INV-DUR-072
describe("a provider that a key pays for and that names no price", { timeout: 30_000 }, () => {
  // The attempt alone remembered it, so each new one bought once more, and the books said that the run had cost nothing.
  it.effect("is paid once by a run under a cap, however many attempts and workers it takes", () => Effect.gen(function* () {
    const bought = unpricedService();
    let tries = 0;
    const busyOnce = Effect.suspend(() => ((tries += 1) === 1 ? new StepError({ signature: "busy", message: "Not now", retryable: true }) : Effect.succeed("done")));
    const twice = workflow("article", { version: 1, input: Nothing }, () => Effect.as(Effect.andThen(ask("draft"), Effect.andThen(step("busy", busyOnce), ask("fix"))), "done"));
    const shop = yield* Effect.promise(() => openShop("per_run_max_millicents = 100000"));
    yield* shop.push("r1");
    yield* shop.attempt("w1", twice);
    expect(shop.view("r1")).toMatchObject({ status: "queued", cost_millicents: 0 });
    yield* shop.attempt("w2", twice);
    expect(shop.view("r1")).toMatchObject({ status: "failed" });
    expect(shop.view("r1").last_error).toContain('"openai-compat" does not say what its work costs');
    expect(bought.times).toBe(1);
  }));

  it.effect("is paid once a day under the day's cap, and not once by each run", () => Effect.gen(function* () {
    const bought = unpricedService();
    const shop = yield* Effect.promise(() => openShop("daily_utc_max_millicents = 100000"));
    for (const [workerId, runId] of [["w1", "r1"], ["w2", "r2"]] as const) {
      yield* shop.push(runId);
      yield* shop.attempt(workerId, article);
    }
    expect(["r1", "r2"].map((runId) => shop.view(runId).status)).toEqual(["passed", "failed"]);
    expect(bought.times).toBe(1);
  }));
});
