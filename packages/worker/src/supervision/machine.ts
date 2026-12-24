/** This machine, which has the code of a factory, as the supervisor of that factory uses it. */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { type AnswerOf, controlPlaneContracts, pathSegment } from "@factorify/application/control-plane/catalog";
import { listed } from "@factorify/application/control-plane/schemas";
import { runProcess } from "@factorify/provider-core/node";
import { type AnyWorkflow, StepContext, StepError } from "@factorify/sdk";
import { type LayerFailed, type WorkflowRegistry, workflowRegistry } from "@factorify/sdk/engine";
import type { SupervisionHost } from "@factorify/supervisor";
import { Effect, type Schema } from "effect";
import { type ControlPlaneClient, isTransient, patiently, type RunHeld, type WorkerClientError } from "../client";
import { SCRATCH_MAX_AGE_MS, sweepStaleScratch } from "../scratch-sweep";
import { environment, type SupervisedFactory } from "./factory-code";
import { looksIn, makePlace, unloadedIn } from "./unloaded";

/** The end of what a command printed is what matters, and an agent reads no more than this at once. */
const MAX_PRINTED = 30_000;
const TEST_MINUTES = 30;

/** Files up to this size are fetched without being asked for, and so is what a reviewer sees first. */
const SMALL_BYTES = 5 * 1024 * 1024;
const MOST_SMALL = 40;
const MOST_LISTED = 100;
const FETCHES_AT_ONCE = 4;
/** What the agent is told of a run at once. All of it is in a file beside that. */
const MAX_TOLD = 40_000;

const failed = (signature: string, message: string) => new StepError({ signature, message });

/** Why something was not done, in the words that the control plane has for the agent. What is too long is never sent, so there is no answer to wait for. */
const asStepError = (error: WorkerClientError): StepError => {
  const message = error.reason ?? (error.undecodable === "question" ? error.message : `The control plane did not answer: ${error.message}`);
  return new StepError({ signature: "supervision_refused", message, ...(isTransient(error) ? { retryable: true } : {}) });
};

/** Ask the control plane something as the launch that this step belongs to. */
const asLaunch = <A>(call: (launch: RunHeld) => Effect.Effect<A, WorkerClientError>): Effect.Effect<A, StepError, StepContext> =>
  StepContext.use(({ runId, attempt }) => Effect.mapError(patiently(call({ runId, attempt })), asStepError));

/** The same JSON with the end of its long texts left out. */
const shortened = (json: Schema.Json, most: number): Schema.Json => {
  if (typeof json === "string") return json.length <= most ? json : `${json.slice(0, most)}... (${json.length} characters in all)`;
  if (json === null || typeof json !== "object") return json;
  // Entries of an array have their places as names.
  return Array.isArray(json) ? json.map((each: Schema.Json) => shortened(each, most)) : Object.fromEntries(Object.entries(json).map(([name, value]) => [name, shortened(value, most)]));
};

/** The same JSON with its long texts cut no further than it takes to be told at once. */
const bounded = (json: Schema.Json): Schema.Json =>
  [20_000, 4_000, 1_000].map((most) => shortened(json, most)).find((each) => JSON.stringify(each).length <= MAX_TOLD) ?? shortened(json, 200);

type SeenRun = AnswerOf<typeof controlPlaneContracts.supervisors.readRun>;
type SeenFile = SeenRun["files"][number];

const onDisk = <A>(work: () => A): Effect.Effect<A, StepError> => Effect.try({ try: work, catch: (error) => failed("file_failed", error instanceof Error ? error.message : String(error)) });

/** What `makeControlPlaneClient` gives that a supervisor's machine uses. */
type Client = Pick<ControlPlaneClient, "readNews" | "readRun" | "stopSupervised" | "startSupervised" | "recordChange" | "makeRunAgain" | "tellPerson" | "readPublishedFile">;

/** Has the code of these workflows ready to be called, or says why it cannot be. */
export type MakeReady = (workflows: ReadonlyArray<AnyWorkflow>) => Effect.Effect<ReadonlyArray<AnyWorkflow>, LayerFailed>;

export const supervisionHost = (factory: SupervisedFactory, client: Client, registry: Pick<WorkflowRegistry, "renew">, makeReady: MakeReady = Effect.succeed): SupervisionHost => {
  const { folder } = factory;

  /** Where a path of the agent's is. It has commands for what is elsewhere, so this only catches its mistakes. */
  const inFolder = (path: string): Effect.Effect<string, StepError> => {
    const place = resolve(folder, path);
    return place.startsWith(`${folder}${sep}`) ? Effect.succeed(place) : Effect.fail(failed("outside_folder", `${path} is not in your folder, ${folder}`));
  };

  const command = (text: string, minutes: number) =>
    Effect.gen(function* () {
      let printed = "";
      let isCut = false;
      const keep = (more: string) => {
        printed += more;
        isCut ||= printed.length > MAX_PRINTED;
        printed = printed.slice(-MAX_PRINTED);
      };
      const end = yield* runProcess({ process: { bin: "/bin/sh", args: ["-c", text], env: environment() }, cwd: folder, timeoutMs: minutes * 60_000, onStdout: keep, onStderr: keep });
      const how = end === null || end.exitCode === null ? `it did not start: ${end?.stderr ?? "the look is over"}` : end.timedOut ? `stopped after ${minutes} min` : `exit ${end.exitCode}`;
      return { isWell: end?.exitCode === 0 && !end.timedOut, text: [...(isCut ? [`[only the last ${MAX_PRINTED} characters]`] : []), printed.trimEnd(), `[${how}]`].filter(Boolean).join("\n") };
    });

  const looks = looksIn(folder);
  /** A folder for what a run made. */
  const placeFor = (run: string): Effect.Effect<string, StepError> => {
    const name = pathSegment(run);
    if (name === undefined) return Effect.fail(failed("no_such_run", `No run is called "${run}"`));
    return onDisk(() => {
      sweepStaleScratch([looks], SCRATCH_MAX_AGE_MS, Date.now());
      const place = join(looks, name);
      makePlace(folder, place);
      return place;
    });
  };

  /** Not kept in memory: a worker that is started again has the change in use, and nobody was told of it. */
  const unloaded = unloadedIn(folder, factory.id);
  /** What was put back, until the agent has answered: one that has no room for a look is asked again later. */
  let unheard: Effect.Success<SupervisionHost["putBack"]>;

  /** Where each file that was fetched came from. One that is made again has the name of the one before. */
  const cameFrom = new Map<string, string>();
  /** Fetch a file unless an earlier look did. */
  const fetched = (place: string, { name, uri, bytes }: SeenFile) =>
    Effect.gen(function* () {
      const file = pathSegment(name);
      if (uri === null || file === undefined) return { not_fetched: "It is not kept anywhere that a worker can read" };
      const path = join(place, file);
      if (cameFrom.get(path) === uri && existsSync(path) && statSync(path).size === bytes) return { path };
      const content = yield* asLaunch((launch) => client.readPublishedFile({ ...launch, uri }));
      yield* onDisk(() => writeFileSync(path, content));
      cameFrom.set(path, uri);
      return { path };
    }).pipe(Effect.catch(({ message }) => Effect.succeed({ not_fetched: message })));

  const lookAtRun = (run: string, named: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const seen = yield* asLaunch((launch) => client.readRun({ ...launch, run }));
      const place = yield* placeFor(run);
      const everything = join(place, "run.json");
      yield* onDisk(() => writeFileSync(everything, JSON.stringify(seen, undefined, 2)));
      const small = new Set(seen.files.filter(({ bytes }) => bytes <= SMALL_BYTES).slice(0, MOST_SMALL));
      const isWanted = (file: SeenFile) => file.isMain || small.has(file) || named.includes(file.name);
      const { files: made, run: about, waitsAt, said } = seen;
      const steps = seen.steps.map(({ error, ...step }) => ({ ...step, error: error && { signature: error.signature, message: error.message } }));
      const files = yield* Effect.forEach(
        // What a reviewer sees first comes first.
        [...made.filter(({ isMain }) => isMain), ...made.filter(({ isMain }) => !isMain)].slice(0, MOST_LISTED),
        (file) => {
          const { url: _url, uri: _uri, ...known } = file;
          return Effect.map(isWanted(file) ? fetched(place, file) : Effect.succeed({ not_fetched: "Name it in `files` to have it" }), (where) => ({ ...known, ...where }));
        },
        { concurrency: FETCHES_AT_ONCE },
      );
      return { did: bounded({ ...about, waitsAt, steps, said }), files, all_of_it: everything };
    });

  return {
    folder,
    get tools() {
      return factory.tools();
    },
    news: asLaunch(client.readNews),
    lookAtRun,
    run: (text, minutes) => Effect.map(command(text, minutes), (ended) => ended.text),
    write: (path, text) =>
      Effect.flatMap(inFolder(path), (place) =>
        onDisk(() => {
          mkdirSync(dirname(place), { recursive: true });
          unloaded.add(place, text);
          writeFileSync(place, text);
        }),
      ),
    edit: (path, before, after) =>
      Effect.gen(function* () {
        const place = yield* inFolder(path);
        const parts = (yield* onDisk(() => readFileSync(place, "utf8"))).split(before);
        if (parts.length !== 2) return yield* failed("text_not_found_once", parts.length === 1 ? `${path} does not hold that text` : `${path} holds that text ${parts.length - 1} times. Give more of what is around it`);
        yield* onDisk(() => {
          unloaded.add(place, parts.join(after));
          writeFileSync(place, parts.join(after));
        });
      }),
    hasUnloaded: unloaded.isAny,
    putBack: Effect.suspend(() => {
      const putBack = unloaded.putBack();
      if (putBack === undefined) return Effect.succeed(unheard);
      const { files, kept, wasTold } = putBack;
      const notice = {
        title: "A change that was cut off is out of the code again",
        detail: `The supervisor had changed ${listed(files, 20)} in ${folder} and not loaded that when its worker ended. The code did not load like that, so every factory in it would have stood still. When the worker started again it put the files back as they were before. What they held is kept in ${kept}. A commit that holds it is still there.`,
        needsThem: false,
      };
      return asLaunch((launch) => client.tellPerson({ ...launch, ...notice })).pipe(Effect.andThen(onDisk(wasTold)), Effect.map(() => (unheard = { files, kept, wasHeard: () => void (unheard = undefined) })));
    }),
    stop: (reason) => asLaunch((launch) => client.stopSupervised({ ...launch, reason })),
    start: asLaunch(client.startSupervised),
    makeAgain: (again) => asLaunch((launch) => client.makeRunAgain({ ...launch, ...again })),
    tell: (notice) => asLaunch((launch) => client.tellPerson({ ...launch, ...notice })),
    load: ({ changed, commit, test }) =>
      Effect.gen(function* () {
        if (test !== undefined) {
          const { isWell, text } = yield* command(test, TEST_MINUTES);
          if (!isWell) return yield* failed("tests_failed", `The code from before stays in use, because the tests did not pass:\n${text}`);
        }
        const unusable = (why: string) => failed("code_unusable", `The code from before stays in use, because this cannot be used: ${why}`);
        yield* Effect.mapError(factory.check, unusable);
        const { workflows: loaded, use } = yield* Effect.mapError(factory.load, unusable);
        // Whatever can be wrong with it is found before it counts, and before any of it is used.
        const workflows = yield* Effect.mapError(makeReady(loaded), ({ message }) => unusable(message));
        yield* Effect.mapError(workflowRegistry(workflows), ({ message }) => unusable(message));
        // One id for however often it has to be said.
        const changeId = randomUUID();
        const { left, elsewhere } = yield* asLaunch((launch) => client.recordChange({ ...launch, changeId, changed, ...(commit === undefined ? {} : { commit }) }));
        yield* Effect.mapError(registry.renew(workflows), ({ message }) => unusable(message));
        use();
        yield* onDisk(unloaded.clear);
        return { left, elsewhere };
      }),
  };
};
