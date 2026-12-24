/** Making media in a step: what an author writes, and what a run remembers of the jobs it paid for. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { type JobProgress, mediaCapability, type MediaProvider } from "@factorify/media-core";
import { makeMedia } from "@factorify/media-core/node";
import { fakeMedia, fakeTalkingHead, fakeVideo } from "@factorify/media-core/testing";
import { Deferred, Effect, Fiber, Schema } from "effect";
import { Activity } from "effect/workflow";
import { afterAll } from "vitest";
import { runWorkflow } from "./engine";
import { agent, generate, generateMedia, humanReview, JournalError, type RunJournal, step, StepError, type StepHost, workflow } from "./index";
import { noteName } from "./protocol";
import { memoryRun, testHost, testWorkflow } from "./testing";

const options = { version: 1, input: Schema.Null };
const folder = mkdtempSync(join(tmpdir(), "generate-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const clip = (name: string, prompt: string) => generate(name, { kind: "video", model: fakeVideo, prompt, durationSec: 4, options: { camera: "still" } });

describe("generate", () => {
  const film = workflow("film", options, () =>
    Effect.gen(function* () {
      const first = yield* clip("first", "Low tide");
      return yield* generate("second", { kind: "video", model: fakeVideo, prompt: "High tide", durationSec: 8, continueFrom: [first] });
    }),
  );

  it.effect("answers with the published file, and a later step carries on from it", () =>
    Effect.gen(function* () {
      const test = yield* testWorkflow(film, {
        input: null,
        media: ({ prompt, continueFrom }, name) => ({ requestId: `${name}-${prompt}-${continueFrom.join()}`, costMillicents: 700 }),
      });
      expect(test.state()).toMatchObject({
        status: "finished",
        value: { uri: "memory://second.mp4", model: "fake/video/large", requestId: "second-High tide-first-Low tide-", costMillicents: 700 },
      });
      expect(test.entries().map(({ name, costMillicents }) => [name, costMillicents])).toEqual([["first", 700], ["second", 700]]);
    }));

  it.effect("refuses what the model does not take before asking for anything", () =>
    Effect.gen(function* () {
      let asked = 0;
      const flow = workflow("w", options, () => generate("head", { kind: "video", model: fakeTalkingHead, prompt: "Hello" }));
      const test = yield* testWorkflow(flow, { input: null, media: () => ((asked += 1), {}) });
      expect(test.state()).toMatchObject({ status: "failed", error: { signature: "media_refused" } });
      expect(asked).toBe(0);
    }));

  it.effect("goes to a worker that has the provider, and is given the author's own needs too", () =>
    Effect.gen(function* () {
      const needs: Array<ReadonlyArray<string>> = [];
      const flow = workflow("w", options, () => generate("clip", { kind: "video", model: fakeVideo, prompt: "Tide", durationSec: 4, needs: ["studio"] }));
      yield* testWorkflow(flow, { input: null, media: () => ({}), takeRoom: (needed) => Effect.sync(() => (needs.push(needed), "taken" as const)) });
      expect(needs).toEqual([["media:fake", "studio"]]);
    }));

  it.effect("can be part of a larger step", () =>
    Effect.gen(function* () {
      const flow = workflow("w", options, () =>
        step("clip", Effect.map(generateMedia({ kind: "video", model: fakeVideo, prompt: "Tide", durationSec: 4 }), ({ uri }) => `See ${uri}`)),
      );
      const test = yield* testWorkflow(flow, { input: null, media: () => ({}) });
      expect(test.state()).toEqual({ status: "finished", value: "See memory://clip.mp4" });
    }));

  it.effect("says so when a test does not provide media", () =>
    Effect.gen(function* () {
      const test = yield* testWorkflow(film, { input: null });
      expect(test.state()).toMatchObject({ status: "failed", error: { signature: "not_in_test" } });
    }));
});

/** A machine that makes media for real, with a provider that costs nothing. */
const studio = (provider: MediaProvider): StepHost => {
  const host = testHost({ agent: ({ prompt }) => prompt });
  return {
    ...host,
    tools: (job) =>
      Effect.map(host.tools(job), (tools) => {
        const make = makeMedia<StepError>({
          providers: [provider],
          step: `run-1/${job.name}`,
          folder,
          because: job.feedback?.note,
          notes: job.notes,
          hold: () => Effect.void,
          release: () => Effect.void,
        });
        return {
          ...tools,
          generateMedia: (request, waiting) =>
            Effect.mapError(make(request, waiting), (error) => {
              if (error._tag === "StepError") return error;
              const { signature, message } = error;
              return new StepError({ signature, message, ...(error._tag === "MediaUnavailable" ? { needs: [mediaCapability(error.provider)] } : {}) });
            }),
        };
      }),
  };
};

describe("a run that pays for a job", () => {
  const flow = workflow("w", options, () =>
    Effect.gen(function* () {
      const line = yield* agent("line", { prompt: "Low tide" });
      const film = yield* clip("clip", line.value);
      yield* humanReview("approve");
      return (yield* agent("title", { prompt: film.requestId ?? "" })).value;
    }),
  );
  const makeRun = () => memoryRun({ workflow: flow, input: null });
  const spent = (memory: ReturnType<typeof makeRun>) => [...memory.entries(), ...memory.forgotten()].reduce((sum, { costMillicents }) => sum + costMillicents, 0);

  // @spec INV-WF-089
  it.effect("collects it after a crash instead of starting another", () =>
    Effect.gen(function* () {
      let progress: JobProgress = { state: "running", lookAgainMs: 60_000 };
      const provider = fakeMedia({ progress: () => progress, costMillicents: 3500 });
      const memory = makeRun();
      const crashed = yield* Effect.forkChild(runWorkflow(flow, { journal: memory.claim(), host: studio(provider) }));
      yield* Effect.promise(() => expect.poll(() => provider.asked.length).toBe(1));
      yield* Fiber.interrupt(crashed);
      expect(memory.entries().filter(({ outcome }) => outcome).map(({ name }) => name)).toEqual(["line", expect.stringMatching(/^clip##job-\w+-1$/)]);

      progress = { state: "done" };
      expect(yield* runWorkflow(flow, { journal: memory.claim(), host: studio(provider) })).toMatchObject({ end: "released", reason: "waiting" });
      memory.answer("approve", { ok: true, value: { by: "ann", automatic: false } });
      expect(yield* runWorkflow(flow, { journal: memory.claim(), host: studio(provider) })).toMatchObject({ end: "finished" });
      expect(memory.outcome()).toEqual({ ok: true, value: "fake-1" });
      expect(provider.paid).toHaveLength(1);
      expect(spent(memory)).toBe(3500);
    }));

  // @spec INV-WF-089
  it.live("collects it also when the attempt ends while the provider is still taking the job", () =>
    Effect.gen(function* () {
      const provider = fakeMedia({ costMillicents: 3500 });
      const submitting = yield* Deferred.make<void>();
      const slow: MediaProvider = {
        ...provider,
        ...(provider.answers === "later" ? { submit: (job) => Effect.andThen(Deferred.succeed(submitting, undefined), Effect.tap(provider.submit(job), Effect.sleep(20))) } : {}),
      };
      const memory = makeRun();
      const stopped = yield* Effect.forkChild(runWorkflow(flow, { journal: memory.claim(), host: studio(slow) }));
      yield* Deferred.await(submitting);
      yield* Fiber.interrupt(stopped);
      yield* runWorkflow(flow, { journal: memory.claim(), host: studio(provider) });
      expect(provider.paid).toHaveLength(1);
      expect(spent(memory)).toBe(3500);
    }));

  // @spec INV-WF-089
  it.effect("corrects what it was charged once, also when the step fails after that and is tried again", () =>
    Effect.gen(function* () {
      const provider = fakeMedia({ costMillicents: 3500 });
      let tries = 0;
      const larger = workflow("w", options, () =>
        step("clip", Effect.flatMap(generateMedia({ kind: "video", model: fakeVideo, prompt: "Tide", durationSec: 4 }), ({ uri }) => ((tries += 1) === 1 ? new StepError({ signature: "busy", message: "busy", retryable: true }) : Effect.succeed(uri)))),
      );
      const memory = memoryRun({ workflow: larger, input: null });
      yield* runWorkflow(larger, { journal: memory.claim(), host: studio(provider) });
      yield* runWorkflow(larger, { journal: memory.claim(), host: studio(provider) });
      expect(memory.outcome()).toMatchObject({ ok: true });
      expect(provider.paid).toHaveLength(1);
      expect(spent(memory)).toBe(3500);
    }));

  it.effect("starts another when it is sent back to the step", () =>
    Effect.gen(function* () {
      const provider = fakeMedia();
      const memory = makeRun();
      yield* runWorkflow(flow, { journal: memory.claim(), host: studio(provider) });
      memory.rewind("clip", "Slower");
      yield* runWorkflow(flow, { journal: memory.claim(), host: studio(provider) });
      expect(provider.paid).toHaveLength(2);
      expect(spent(memory)).toBe(8000);
    }));

  it.effect("goes to a worker that has the provider, without a failure", () =>
    Effect.gen(function* () {
      const memory = makeRun();
      const other: MediaProvider = { id: "other", models: [], answers: "at-once", generate: () => Effect.die("unused") };
      expect(yield* runWorkflow(flow, { journal: memory.claim(), host: studio(other) })).toMatchObject({ end: "released", reason: "elsewhere" });
      expect(memory.entries().find(({ name }) => name === "clip")?.outcome).toBeUndefined();
      expect(yield* runWorkflow(flow, { journal: memory.claim(), host: studio(fakeMedia()) })).toMatchObject({ reason: "waiting" });
    }));

  it.effect("pays for nothing when the journal cannot be written", () =>
    Effect.gen(function* () {
      const provider = fakeMedia();
      const journal = makeRun().claim();
      const down = new JournalError({ reason: "unavailable", message: "No answer" });
      const failed = yield* Effect.flip(
        runWorkflow(flow, {
          journal: { ...journal, startStep: (entry) => (entry.name.startsWith(noteName("clip", "")) ? down : journal.startStep(entry)) },
          host: studio(provider),
        }),
      );
      expect(failed).toMatchObject({ reason: "unavailable" });
      expect(provider.paid).toEqual([]);
    }));

  // @spec INV-WF-153
  it.effect("uses up no try of Activity.retry when the journal cannot be written", () =>
    Effect.gen(function* () {
      const provider = fakeMedia();
      const retried = workflow("w", options, () => clip("clip", "Tide").pipe(Activity.retry({ times: 1 }), Effect.as(null)));
      const memory = memoryRun({ workflow: retried, input: null });
      const journal = memory.claim();
      const down = new JournalError({ reason: "unavailable", message: "No answer" });
      const lost = { ...journal, startStep: (entry: Parameters<RunJournal["startStep"]>[0]) => (entry.name.startsWith(noteName("clip", "")) ? down : journal.startStep(entry)) };
      yield* Effect.flip(runWorkflow(retried, { journal: lost, host: studio(provider) }));
      expect(yield* runWorkflow(retried, { journal: memory.claim(), host: studio(provider) })).toMatchObject({ end: "finished" });
      expect(memory.entries().filter(({ kind, name }) => kind === "step" && !name.includes("##")).map(({ name }) => name)).toEqual(["clip"]);
      expect(provider.paid).toHaveLength(1);
    }));

  it.effect.each(["unavailable", "lease_lost"] as const)("pays for nothing else either, though the step goes on without the job: %s", (reason) =>
    Effect.gen(function* () {
      const provider = fakeMedia();
      const film = (prompt: string) => generateMedia({ kind: "video", model: fakeVideo, prompt, durationSec: 4 });
      let wentOn = false;
      const stubborn = workflow("w", options, () =>
        step(
          "clip",
          film("Tide").pipe(
            Effect.catchTag("StepError", () => {
              wentOn = true;
              return film("Sand");
            }),
            Effect.as("made"),
          ),
        ),
      );
      const journal = memoryRun({ workflow: stubborn, input: null }).claim();
      let notes = 0;
      const failed = yield* Effect.flip(
        runWorkflow(stubborn, {
          journal: {
            ...journal,
            startStep: (entry) =>
              entry.name.startsWith(noteName("clip", "")) && (notes += 1) === 1 ? new JournalError({ reason, message: "No" }) : journal.startStep(entry),
          },
          host: studio(provider),
        }),
      );
      expect(failed).toMatchObject({ reason });
      expect(provider.paid).toEqual([]);
      expect(wentOn).toBe(reason === "unavailable");
    }),
  );

  it.effect("starts no job once the run is cancelled", () =>
    Effect.gen(function* () {
      const provider = fakeMedia();
      const memory = makeRun();
      const journal = memory.claim();
      const end = yield* runWorkflow(flow, {
        journal: { ...journal, startStep: (entry) => Effect.tap(journal.startStep(entry), () => Effect.sync(() => entry.name === "clip" && memory.requestCancel())) },
        host: studio(provider),
      });
      expect(end).toEqual({ end: "cancelled" });
      expect(provider.paid).toEqual([]);
    }));

  it.effect("starts no job once the attempt is stopped, though the journal has just taken the note's start", () =>
    Effect.gen(function* () {
      const provider = fakeMedia();
      const memory = makeRun();
      const journal = memory.claim();
      const asked = yield* Deferred.make<void>();
      const slow: RunJournal = {
        ...journal,
        startStep: (entry) =>
          entry.name.startsWith(noteName("clip", "")) ? Effect.andThen(Deferred.succeed(asked, undefined), Effect.delay(journal.startStep(entry), 20)) : journal.startStep(entry),
      };
      const stopped = yield* Effect.forkChild(runWorkflow(flow, { journal: slow, host: studio(provider) }));
      yield* Deferred.await(asked);
      yield* Fiber.interrupt(stopped);
      expect(provider.paid).toEqual([]);
    }));

  it.effect("keeps the names of notes to itself", () =>
    Effect.gen(function* () {
      const taken = workflow("w", options, () => step("clip##job", Effect.succeed("1")));
      const test = yield* testWorkflow(taken, { input: null });
      expect(test.state()).toMatchObject({ status: "failed", error: { signature: "workflow_mistake" } });
    }));
});
