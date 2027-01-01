/** SupervisionHost contract shared by supervise.ts and tools.ts. */
import type { BoundAgentTools, StepContext, StepError, Tool } from "@factorify/sdk";
import type { Effect, Schema } from "effect";
import type { News } from "./launch";
import type { PutBack } from "./words";

type Done<A> = Effect.Effect<A, StepError, StepContext>;

/** A machine that has the code of a factory, as its supervisor uses it. */
export interface SupervisionHost {
  /** The folder of the code, where the agent works. */
  readonly folder: string;
  /** Tools of the factory's own, which its vertical lends the supervisor (legacy). */
  readonly tools: ReadonlyArray<Tool>;
  /** `effect/ai` toolkit of the factory's own, which its vertical lends the supervisor. */
  readonly boundTools?: BoundAgentTools | undefined;
  readonly news: Done<News>;
  /** What a run did, with its files fetched into the folder: the big ones only when they are named. */
  readonly lookAtRun: (run: string, files: ReadonlyArray<string>) => Done<Schema.Json>;
  /** What a shell command printed and how it ended, whether or not that was well. */
  readonly run: (command: string, minutes: number) => Done<string>;
  readonly write: (path: string, text: string) => Done<void>;
  readonly edit: (path: string, before: string, after: string) => Done<void>;
  /** Whether files were written or edited since the code was last loaded. What a command changes is not seen. */
  readonly hasUnloaded: () => boolean;
  /** The files that its worker put back when it started, because the code did not load with what was left in them, and where that is kept. The person is told first, once. It is answered until the agent `wasHeard`. */
  readonly putBack: Done<(PutBack & { readonly wasHeard: () => void }) | undefined>;
  /** `byPerson`: a person had stopped it before, so it is theirs to start. */
  readonly stop: (reason: string) => Done<{ readonly byPerson: boolean }>;
  /**
   * Test the code with this command, check it and use it from now on. Answers how many more changes may be loaded, and
   * which other workers have this code and go on with what they have.
   */
  readonly load: (change: { readonly changed: string; readonly commit?: string; readonly test?: string }) => Done<{ readonly left: number; readonly elsewhere: ReadonlyArray<string> }>;
  readonly makeAgain: (again: { readonly run: string; readonly fromStep: string; readonly note: string }) => Done<void>;
  readonly start: Done<void>;
  readonly tell: (notice: { readonly title: string; readonly detail: string; readonly needsThem: boolean }) => Done<void>;
}
