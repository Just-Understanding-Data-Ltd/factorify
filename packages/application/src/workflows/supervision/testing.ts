/** A factory that is looked after, with its launches carried out by hand, for tests. */
import { agentSessions } from "@domains/agents/schema";
import { listLaunches } from "@domains/factories";
import type { SupervisorSettings, VerticalFactorySpec } from "@factorify/sdk/factory-settings";
import { parseJson } from "@factorify/testing/testing";
import { Effect } from "effect";
import { renewWorkerLease } from "../../features/workers/use-cases";
import { failed, factory, later, ok, t } from "../run-workflow/testing";
import { registerVerticalPlugin } from "../plugins";
import { superviseFactories } from "./launching";

export const MINUTE = 60_000;
export const SUPERVISOR = { agent: { name: "keeper", instanceId: "claude" }, every: "30 minutes", prompt: "Look at the captions." } as const satisfies SupervisorSettings;

const load = (over: Partial<VerticalFactorySpec>) =>
  registerVerticalPlugin(t.db, { id: "films", name: "Films", version: "1", rubrics: [], factories: [factory("films", { name: "Films", approvalMode: "auto_approve", ...over })], arms: [] });

/** Load the factory "films", looked after by this supervisor. */
export const loadFilms = (supervisor: SupervisorSettings = SUPERVISOR) => load({ supervisor });
/** Load another factory, "books", in a vertical of its own and looked after in the same way. */
export const loadBooks = () =>
  registerVerticalPlugin(t.db, { id: "books", name: "Books", version: "1", rubrics: [], factories: [factory("books", { name: "Books", supervisor: SUPERVISOR })], arms: [] });
/** Load it with code that names no supervisor. */
export const withoutSupervisor = () => load({});

/** A worker that has the code of "films". */
export const addKeeper = (id = "keeper") => t.register(id, { workflows: ["factorify-supervisor@1"], capabilities: ["code:films"] });

/** Load "films" with a worker for it, and have the control plane see it for the first time. */
export const openFilms = (supervisor?: SupervisorSettings) =>
  Effect.gen(function* () {
    yield* loadFilms(supervisor);
    yield* addKeeper();
    yield* sweep();
  });

export const sweep = () => Effect.suspend(() => superviseFactories(t.deps, new Date()));
/** Let some minutes pass, and have the control plane look round. */
export const sweepAfter = (minutes: number) =>
  Effect.suspend(() => {
    later(minutes * MINUTE);
    // A worker that is quiet for long counts as gone.
    return Effect.andThen(addKeeper(), sweep());
  });

export const launches = () => listLaunches(t.db.orm, "films", 50);
/** The id of the newest launch. */
export const newest = (): string => launches()[0]?.id ?? "none";
export const inputOf = (runId: string) => parseJson(t.runRow(runId).manifest_json);

/** Make a film from its start to its end, which it fails with `error` when there is one. */
export const film = (runId: string, { score, error }: { readonly score?: number; readonly error?: string } = {}) =>
  Effect.gen(function* () {
    // Nothing is new that happened at the very instant of a look.
    later(1000);
    yield* t.push(runId, "films");
    const attempt = yield* t.take(runId);
    yield* attempt.step("write", "A film");
    if (score !== undefined) yield* attempt.judge("check", score);
    yield* attempt.finish(error === undefined ? ok("done") : failed(error));
  });

/** Take up the newest launch, as the worker with the code does, and hold it for an hour. */
export const begin = () =>
  Effect.suspend(() => t.take(newest(), "keeper")).pipe(Effect.tap(({ runId, attempt }) => renewWorkerLease.run(t.deps, { workerId: "keeper", runId, attempt, leaseTtlSec: 3600 })));

/** What a look is saved as. */
export const looked = (found = "All is well") => ({ until: new Date().toISOString(), found });

/** Have an agent say something in a launch, so that there is a conversation to go on with. */
export const talk = (runId: string) =>
  Effect.sync(() => {
    const at = new Date().toISOString();
    t.db.orm
      .insert(agentSessions)
      .values({ session_id: `${runId}:look-1`, run_id: runId, stage_id: "look-1", protocol: "claude-agent-rpc", provider_id: "claude", native_session_id: `native-${runId}`, status: "completed", created_at: at, updated_at: at })
      .run();
  });

/** Carry the newest launch out: one look, and its end. */
export const carryOut = (found?: string) =>
  Effect.gen(function* () {
    const attempt = yield* begin();
    yield* talk(attempt.runId);
    yield* attempt.step("look-1", looked(found));
    yield* attempt.finish(ok({ looks: 1, found: found ?? "All is well" }));
    return attempt.runId;
  });
