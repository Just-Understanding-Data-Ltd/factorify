import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { defineFactory } from "./factory";
import type { CommandRun } from "./journal";
import { StepError } from "./journal";
import { MediaProbe, probeMedia } from "./media-probe";
import { step } from "./step";
import { testFactory } from "./testing";
import { workflow } from "./workflow";
import { onTestFinished } from "vitest";

const tempDir = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "factorify-probe-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const answer = JSON.stringify({
  streams: [
    { codec_type: "video", codec_name: "h264", width: 1080, height: 1920, avg_frame_rate: "30/1", duration: "2.000000" },
    { codec_type: "audio", codec_name: "aac", sample_rate: "48000", channels: 2, duration: "2.021333" },
  ],
  format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "2.021333" },
});

const input = Schema.Struct({ path: Schema.String });

/** A factory whose one step asks what the file is, and says why when it cannot be told. */
const asking = defineFactory({
  workflow: workflow("measure", { version: 1, input }, ({ path }) =>
    step(
      "probe",
      probeMedia({ path, containers: ["mov"], timeoutSec: 4 }).pipe(
        Effect.map((probe) => Schema.encodeSync(Schema.fromJsonString(MediaProbe))(probe)),
        Effect.catchTag("MediaUnreadable", ({ reason, path: whole }) => Effect.succeed(`${reason}: ${whole}`)),
      ),
    ),
  ),
});

describe("what a step learns of a media file", () => {
  it.effect("comes from ffprobe, run as the step's commands are and for as long as the step says", () => Effect.gen(function* () {
    const path = join(tempDir(), "clip.mp4");
    writeFileSync(path, "film");
    const ran: Array<CommandRun> = [];
    const run = yield* testFactory(asking, { input: { path }, command: (command) => (ran.push(command), answer) });
    const state = run.state();
    const probe = yield* Schema.decodeEffect(Schema.fromJsonString(MediaProbe))(state.status === "finished" && typeof state.value === "string" ? state.value : "");
    expect(probe).toMatchObject({ kind: "video", seconds: 2.021333, roundedSeconds: 2.02, picture: { seconds: 2, framesPerSecond: 30 }, sound: { seconds: 2.021333, sampleRate: 48_000 } });
    expect(ran.map(({ command, timeoutSec }) => [command[0], command.includes("-format_whitelist"), command.at(-1), timeoutSec])).toEqual([["ffprobe", true, `file:${path}`, 4]]);
  }));

  it.effect("is of a file in the run's folder when its path is not whole, and a failure that says why", () => Effect.gen(function* () {
    const run = yield* testFactory(asking, { input: { path: "clips/gone.mp4" }, command: () => answer });
    expect(run.state()).toEqual({ status: "finished", value: "no_file: /test-run/clips/gone.mp4" });
  }));

  it.effect("is a failure of the probe when ffprobe refuses the file, and stays the step's own when the step was stopped", () => Effect.gen(function* () {
    const path = join(tempDir(), "clip.mp4");
    writeFileSync(path, "not a film");
    const refused = yield* testFactory(asking, { input: { path }, command: () => Effect.fail(new StepError({ signature: "command_exit_1", message: "ffprobe: Invalid data found when processing input" })) });
    expect(refused.state()).toEqual({ status: "finished", value: `not_media: ${path}` });
    const stopped = yield* testFactory(asking, { input: { path }, command: () => Effect.fail(new StepError({ signature: "lease_lost", message: "The attempt was stopped" })) });
    expect(stopped.state()).toMatchObject({ status: "failed" });
  }));
});
