import { ArmPacingSchema } from "@domains/bandit-arms/api";
import { signWebhookPayload } from "@domains/factories";
import { defaultFactorifyConfig, mergeFactorifyConfig } from "@factorify/config";
import type { ProviderLimit } from "@factorify/provider-core/model";
import { Effect, Schema } from "effect";
import { describe, expect, it, vi } from "vitest";
import { spawnChildRun } from "../features/runs/use-cases";
import type { ControlPlaneError } from "../platform/schemas";
import { registerVerticalPlugin } from "./plugins";
import { proposeUniqueTopics } from "./propose-topics";
import { factory, later, reopen, t, T0, useWorkflowTest } from "./run-workflow/testing";

useWorkflowTest();

const RUNS = 8;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** A new control plane with a factory whose two arms use another agent each, and have done equally well. */
const open = Effect.fnUntraced(function* (enabled: boolean) {
  vi.setSystemTime(T0);
  // The same draws each time, so what pacing changes is all that differs.
  let draws = 0;
  vi.spyOn(Math, "random").mockImplementation(() => ((draws += 1) * 0.618) % 1);
  yield* reopen(mergeFactorifyConfig({ providerPacing: { ...defaultFactorifyConfig.providerPacing, enabled } }));
  yield* registerVerticalPlugin(t.db, {
    id: "news",
    name: "News",
    version: "1",
    rubrics: [],
    factories: [factory("news", { agents: [{ name: "writer" }] })],
    arms: ["claude", "codex"].map((provider) => ({
      id: provider,
      factoryId: "news",
      slug: `with-${provider}`,
      status: "active",
      configJson: JSON.stringify({ provider }),
    })),
  });
  t.db.raw.exec("UPDATE bandit_arms SET trials = 40, reward_sum = 20 WHERE factory_id = 'news'");
});

type Left = Readonly<Record<"claude" | "codex", number>>;

/** A worker tells what is left of each agent's week, half of which is still to come. */
const tellLimits = (left: Left) => {
  const weekly = (remainingPct: number): ProviderLimit => ({
    name: "Weekly",
    periodMinutes: 7 * 24 * 60,
    remainingPct,
    resetsAt: new Date(T0 + 84 * HOUR_MS).toISOString(),
  });
  const providerLimits = Object.entries(left).map(([providerId, remainingPct]) => ({ providerId, limits: [weekly(remainingPct)] }));
  return t.deps.providerCredentials.updateOAuthFlowFromWorker({ workerId: "w1", providerLimits });
};

const each = (start: (n: number) => Effect.Effect<object, ControlPlaneError>, everyMs = 1_000) =>
  Effect.gen(function* () {
    for (let n = 0; n < RUNS; n += 1) {
      later(everyMs);
      yield* start(n);
    }
  });

/** Every way in which a run is started: each starts as many, one after the other, with this arm if it is given one. */
const WAYS = {
  "a schedule": Effect.fnUntraced(function* (armId?: string) {
    yield* t.deps.schedules.createSchedule({ id: "often", name: "Often", factoryId: "news", cronExpr: "* * * * *", overlapPolicy: "allow", armId });
    yield* each(() => t.deps.schedules.tickDueSchedules(new Date(), 60), MINUTE_MS);
  }),
  "a webhook": Effect.fnUntraced(function* (armId?: string) {
    const { signingSecretOnce } = yield* t.deps.webhooks.createTrigger({ name: "CMS", factoryId: "news", ...(armId ? { armId } : {}) });
    // The choice goes by the ids of the trigger and the delivery, so it has to be the same one each time.
    t.db.raw.exec("UPDATE webhook_triggers SET id = 'cms'");
    yield* each((n) => {
      const rawBody = JSON.stringify({ topic: `Post ${n}` });
      return t.deps.webhooks.ingestDelivery({ triggerId: "cms", rawBody, headers: { "x-factorify-signature": signWebhookPayload(rawBody, signingSecretOnce) } });
    });
  }),
  "a push": (armId?: string) => each((n) => t.deps.queueAndon.pushBatch("default", { factoryId: "news", armId, items: [{ title: `Item ${n}`, payloadJson: "{}" }] })),
  "proposed topics": (armId?: string) => each((n) => proposeUniqueTopics(t.deps, "default", { factoryId: "news", armId, topics: [{ title: `Topic ${n}`, payloadJson: "{}" }] })),
  "another run": Effect.fnUntraced(function* (armId?: string) {
    yield* t.push("parent");
    yield* each((n) => spawnChildRun.run(t.deps, { parentRunId: "parent", parentStageId: "draft", factoryId: "news", armId, title: `Part ${n}`, payloadJson: "{}" }));
  }),
  "a workflow": Effect.fnUntraced(function* (armId?: string) {
    const parent = yield* t.begin("parent");
    yield* each((n) => parent.ask({ kind: "child", name: `part-${n}`, factoryId: "news", armId, title: `Part ${n}`, input: {} }));
  }),
};

const Manifest = Schema.fromJsonString(
  Schema.Struct({ armId: Schema.String, armSelectionReason: Schema.String, armPacing: Schema.optionalKey(ArmPacingSchema) }),
);
/** What the runs of the factory say of their arms, in the order they were started. */
const choices = () =>
  t.db.raw
    .prepare("SELECT manifest_json FROM factory_runs WHERE factory_id = 'news' ORDER BY rowid")
    .all()
    .map((run) => Schema.decodeUnknownSync(Manifest)(run["manifest_json"]));
const armsOf = (chosen: ReturnType<typeof choices>) => chosen.map(({ armId }) => armId);

interface Moment {
  readonly pacing: "on" | "off";
  /** What a worker told, if it did, and how long ago. */
  readonly left?: Left;
  readonly toldMsAgo?: number;
  readonly armId?: string;
}

describe.each(Object.entries(WAYS))("runs that are started by %s", (_, start) => {
  const chosenWith = Effect.fnUntraced(function* ({ pacing, left, toldMsAgo = 0, armId }: Moment) {
    yield* open(pacing === "on");
    if (left) yield* tellLimits(left);
    later(toldMsAgo);
    yield* start(armId);
    const chosen = choices();
    expect(chosen).toHaveLength(RUNS);
    return chosen;
  });

  // @spec INV-DISPATCH-088
  it("get no arm whose agent has only its reserve left while pacing is on, and say what it did", () => Effect.runPromise(Effect.gen(function* () {
    const left = { claude: 3, codex: 52.5 };
    const usual = yield* chosenWith({ pacing: "off", left });
    expect(new Set(armsOf(usual))).toEqual(new Set(["claude", "codex"]));
    expect(usual.filter(({ armPacing }) => armPacing)).toEqual([]);

    const paced = yield* chosenWith({ pacing: "on", left });
    expect(new Set(armsOf(paced))).toEqual(new Set(["codex"]));
    for (const { armPacing } of paced) expect(armPacing).toMatchObject({ multiplier: 1, leftOut: ["claude"] });
    expect(paced.some(({ armPacing }) => armPacing?.insteadOf === "claude")).toBe(true);
  })));

  // @spec INV-DISPATCH-089
  it("still start when every agent has only its reserve left, with the arms that they get without pacing", () => Effect.runPromise(Effect.gen(function* () {
    const usual = yield* chosenWith({ pacing: "off" });
    const paced = yield* chosenWith({ pacing: "on", left: { claude: 3, codex: 4 } });
    expect(armsOf(paced)).toEqual(armsOf(usual));
    for (const { armPacing } of paced) expect(armPacing).toEqual({ multiplier: 1, leftOut: [], allAtReserve: true });
  })));

  // @spec INV-DISPATCH-090
  it("get the arms that they get without pacing when nothing is known of the limits, or nothing new", () => Effect.runPromise(Effect.gen(function* () {
    const usual = yield* chosenWith({ pacing: "off" });
    expect(armsOf(yield* chosenWith({ pacing: "on" }))).toEqual(armsOf(usual));
    const late = yield* chosenWith({ pacing: "off", toldMsAgo: HOUR_MS });
    const paced = yield* chosenWith({ pacing: "on", left: { claude: 3, codex: 52.5 }, toldMsAgo: HOUR_MS });
    expect(armsOf(paced)).toEqual(armsOf(late));
    for (const { armPacing } of paced) expect(armPacing).toEqual({ multiplier: 1, leftOut: [] });
  })));

  // @spec INV-DISPATCH-091
  it("keep the arm that is named, and get the same one again when all is as it was", () => Effect.runPromise(Effect.gen(function* () {
    const named = yield* chosenWith({ pacing: "on", left: { claude: 3, codex: 52.5 }, armId: "with-claude" });
    for (const { armId, armSelectionReason, armPacing } of named) expect([armId, armSelectionReason, armPacing]).toEqual(["claude", "pinned", undefined]);

    const asItWas = { pacing: "on", left: { claude: 30, codex: 80 } } as const;
    expect(yield* chosenWith(asItWas)).toEqual(yield* chosenWith(asItWas));
  })));
});
