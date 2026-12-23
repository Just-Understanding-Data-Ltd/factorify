/** What runs made in other systems: recording it by hand, listing it, and finding which run made something. */
import { Effect } from "effect";
import { findEntry, findExternalRef, listExternalRefs, nameOfRef, recordExternalRef } from "@domains/factory-runs";
import { attempt, inTransaction } from "@factorify/runtime";
import { keysetPage, readKeysetCursor } from "../../platform/db/keyset";
import { refuse, useCase } from "../../platform/use-case";
import { announceExternalRef } from "../../workflows/announce-external-ref";
import * as contract from "./contract";

export const recordRef = useCase({
  ...contract.recordRef,
  deps: ["db", "dispatch", "instrumentation"],
  run: (deps, { runId, stepName, ...ref }) =>
    Effect.gen(function* () {
      const run = yield* deps.dispatch.requireRun(runId);
      const recorded = yield* inTransaction(deps.db.orm, (tx) =>
        // Nobody can send a run back whose history was deleted, so there the name does no harm.
        stepName && run.history_pruned_at === null && !findEntry(tx, runId, stepName)
          ? refuse("bad_request", `Run "${runId}" has no step called "${stepName}"`)
          : recordExternalRef(tx, ref, { runId, factoryId: run.factory_id, stepName, at: new Date().toISOString() }),
      );
      if (recorded.created) yield* announceExternalRef(deps, recorded.ref);
      return { ok: true as const, ...recorded };
    }),
});

export const listRefs = useCase({
  ...contract.listRefs,
  deps: ["db"],
  run: ({ db }, { cursor, limit, ...filter }) =>
    Effect.gen(function* () {
      const last = yield* readKeysetCursor(cursor, "Invalid keyset cursor on /v1/refs");
      const after = last && { publishedAt: last.createdAt, id: last.id };
      const found = yield* attempt("all", () => listExternalRefs(db.orm, { ...filter, after, limit }));
      const { items: refs, ...pageEnd } = keysetPage(found, limit, ({ published_at }) => published_at);
      return { refs, ...pageEnd };
    }),
});

export const findRef = useCase({
  ...contract.findRef,
  deps: ["db"],
  run: ({ db }, key) =>
    Effect.gen(function* () {
      const ref = yield* attempt("get", () => findExternalRef(db.orm, key));
      return ref ? { ref } : yield* refuse("not_found", `There is no external ref ${nameOfRef(key)}`);
    }),
});

export const refUseCases = [recordRef, listRefs, findRef] as const;
