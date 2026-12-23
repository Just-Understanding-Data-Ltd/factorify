/** What a worker's attempts owe, kept on disk: one that was killed tells it when it starts again. */
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StepUsageSchema } from "@factorify/sdk/protocol";
import { Effect, Option, Schema } from "effect";
import { type ControlPlaneClient, isTransient, patiently } from "./client";
import { stateFolder } from "./machine-share";

/** Where older workers keep it. The system empties this folder, and one that was killed may still owe. */
const OLDER_ROOT = join(tmpdir(), "factorify-owed-spend");

const OwedSpendSchema = Schema.Struct({
  step: Schema.String,
  costMillicents: Schema.Number,
  providerId: Schema.optional(Schema.String),
  /** What the step used, also when it cost nothing. */
  usage: Schema.optional(Schema.Array(StepUsageSchema)),
});
export type OwedSpend = typeof OwedSpendSchema.Type;
const AttemptSchema = Schema.Struct({ runId: Schema.String, attempt: Schema.Number, owed: Schema.Array(OwedSpendSchema) });
type OwingAttempt = typeof AttemptSchema.Type;
const decodeAttempt = Schema.decodeOption(Schema.fromJsonString(AttemptSchema));

export const makeOwedSpendStore = (controlPlaneUrl: string, workerId: string) => {
  const own = createHash("sha256").update(JSON.stringify([controlPlaneUrl, workerId])).digest("hex").slice(0, 32);
  const folder = join(stateFolder("owed-spend"), own);
  const older = join(OLDER_ROOT, own);

  /** Replaces what was kept for the attempt. A disk that takes nothing must not stop the run. */
  const keep = (attempt: OwingAttempt): void => {
    const file = `${encodeURIComponent(attempt.runId)}-${attempt.attempt}.json`;
    const path = join(folder, file);
    try {
      if (attempt.owed.length === 0) return [folder, older].forEach((each) => rmSync(join(each, file), { force: true }));
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      writeFileSync(`${path}.new`, JSON.stringify(attempt), { mode: 0o600 });
      renameSync(`${path}.new`, path);
    } catch {
      // The attempt still tells it at its end.
    }
  };

  const keptIn = (place: string): ReadonlyArray<OwingAttempt> => {
    try {
      const files = readdirSync(place).filter((name) => name.endsWith(".json"));
      return files.flatMap((name) => Option.toArray(decodeAttempt(readFileSync(join(place, name), "utf8"))));
    } catch {
      return [];
    }
  };
  const kept = (): ReadonlyArray<OwingAttempt> => [...keptIn(folder), ...keptIn(older)];

  /** Tell what is still owed, such as by earlier lives of this worker. The control plane counts what a step cost, and what it used, once per attempt. */
  const tell = (attempts: ReadonlyArray<OwingAttempt>, client: Pick<ControlPlaneClient, "stopStep">): Effect.Effect<void> =>
    Effect.forEach(
      attempts,
      ({ runId, attempt, owed }) =>
        Effect.filter(owed, ({ step, ...spend }) =>
          patiently(client.stopStep({ runId, attempt, name: step, ...spend })).pipe(
            // The control plane has heard it, also when this worker cannot read what it answered.
            Effect.match({ onSuccess: () => false, onFailure: (error) => error.answer === undefined && isTransient(error) }),
          ),
        ).pipe(Effect.map((untold) => keep({ runId, attempt, owed: untold }))),
      { discard: true },
    );

  return { keep, kept, tell };
};

export type OwedSpendStore = ReturnType<typeof makeOwedSpendStore>;
