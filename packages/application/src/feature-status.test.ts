import { FeatureBoard } from "@tx-agent-kit/feature-board";
import {
  dbLayer,
  provideScoped,
  run,
  type DomainError,
} from "@tx-agent-kit/runtime";
import { Effect, Layer } from "effect";
import { afterEach, beforeEach, expect, it } from "vitest";
import { memoryD1 } from "./memory-d1.test-support";

let harness: Effect.Success<ReturnType<typeof memoryD1>>;
beforeEach(async () => {
  harness = await run(memoryD1());
});
afterEach(() => run(harness.dispose));

const board = <A>(
  use: (service: FeatureBoard["Service"]) => Effect.Effect<A, DomainError>,
) =>
  run(
    provideScoped(
      FeatureBoard.use(use),
      FeatureBoard.Live.pipe(
        Layer.provide(
          dbLayer(harness.env.CONTROL_DB, harness.env.SHARD_0, "tenant-1"),
        ),
      ),
    ),
  );

const statusEvents = () =>
  harness.env.SHARD_0.prepare(
    "SELECT id FROM domain_events WHERE type = 'feature.status_changed'",
  )
    .all()
    .then((rows) => rows.results.length);

it("emits feature.status_changed only when the status actually changes", async () => {
  const { feature } = await board((s) =>
    s.create("admin", { title: "Dark mode", description: "" }),
  );
  await board((s) => s.setStatus("admin", feature.id, "planned"));
  expect(await statusEvents()).toBe(1);

  const repeated = await board((s) =>
    s.setStatus("admin", feature.id, "planned"),
  );

  expect(repeated.feature.status).toBe("planned");
  expect(await statusEvents()).toBe(1);
});
