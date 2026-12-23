/**
 * External refs: link a run to items it created in external systems, for work published inside a
 * step or posted by hand. Unique on (system, kind, externalId); outlives journal pruning.
 */
import { Effect } from "effect";
import { findExternalRef, listExternalRefs, recordExternalRef } from "@factorify/factory-runs";
import * as contract from "../catalog/refs";
import { ControlPlaneError } from "../schemas";
import { refuse, useCase } from "../use-case";
import { requireRun } from "./runs";

export const recordRef = useCase({
  ...contract.recordRef,
  deps: ["db", "execRepo", "instrumentation"],
  run: (deps, input) =>
    Effect.gen(function* () {
      const run = yield* requireRun(deps.execRepo, input.runId);
      const at = new Date().toISOString();
      const recorded = yield* deps.db.withImmediateTx(() =>
        recordExternalRef(deps.db.orm, {
          runId: run.id,
          factoryId: run.factory_id,
          stepName: input.stepName,
          system: input.system,
          kind: input.kind,
          externalId: input.externalId,
          url: input.url,
          publishedAt: input.publishedAt,
          at,
        }),
      );
      if (!recorded.ok) return yield* refuse(recorded.code, recorded.message);
      if (recorded.created) {
        yield* deps.instrumentation.emit({
          eventType: "external_ref_recorded",
          actor: "operator",
          runId: run.id,
          factoryId: run.factory_id,
          payload: {
            refId: recorded.ref.id,
            system: recorded.ref.system,
            kind: recorded.ref.kind,
            externalId: recorded.ref.external_id,
            publishedAt: recorded.ref.published_at,
          },
        });
      }
      return { ok: true as const, ref: recorded.ref, created: recorded.created };
    }),
});

export const listRefs = useCase({
  ...contract.listRefs,
  deps: ["db"],
  run: (deps, filter) =>
    Effect.sync(() => ({
      refs: listExternalRefs(deps.db.orm, {
        ...(filter.runId ? { runId: filter.runId } : {}),
        ...(filter.factoryId ? { factoryId: filter.factoryId } : {}),
        ...(filter.system ? { system: filter.system } : {}),
        ...(filter.publishedBefore ? { publishedBefore: filter.publishedBefore } : {}),
        ...(filter.publishedAfter ? { publishedAfter: filter.publishedAfter } : {}),
        limit: filter.limit,
      }),
    })),
});

export const findRef = useCase({
  ...contract.findRef,
  deps: ["db"],
  run: (deps, key) =>
    Effect.gen(function* () {
      const ref = findExternalRef(deps.db.orm, key);
      if (!ref) {
        return yield* new ControlPlaneError({
          code: "not_found",
          message: `External ref ${key.system}/${key.kind}/${key.externalId} not found`,
        });
      }
      return { ref };
    }),
});

export const refUseCases = [recordRef, listRefs, findRef] as const;
