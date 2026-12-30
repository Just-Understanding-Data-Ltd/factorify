/**
 * An agent that looks after a factory, as an ordinary typed workflow. A launch looks at what is new, and then goes on
 * looking for as long as its agent has something to wait for. All of its looks, and those of the launches before it,
 * are one conversation. It decides nothing itself: what its agent does, it does with tools, and the control plane has
 * the last word on each.
 */
import { Agent, type BoundAgentTools, defineFactory, definePlugin, sleep, step, type StepContext, StepError, throughAgent, type Tool, workflow } from "@factorify/sdk";
import { everyMs } from "@factorify/sdk/factory-settings";
import { Duration, Effect, type Schema } from "effect";
import { codeCapability, LaunchInput, Launched, Look, LOOK, type News, SUPERVISOR_FACTORY_ID } from "./launch";
import { askWithTools } from "./tools";
import { briefing, goingOn, ONCE_MORE, type PutBack, putBackText, UNLOADED } from "./words";

/** An agent that mends something runs tests and waits for them, so it has long. */
const LONGEST_LOOK = "3 hours";
/** A launch that has looked so often ends. The next one goes on with the conversation. */
const MOST_LOOKS = 50;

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

const keeperOf = ({ supervisor }: LaunchInput, host?: SupervisionHost) => {
  const { name, tools: _names, ...settings } = supervisor.agent;
  const base = Agent(name, { ...settings, ...(host && host.tools.length > 0 ? { tools: host.tools } : {}) });
  return host?.boundTools ? { ...base, boundTools: host.boundTools } : base;
};

/** One look: the agent is told what is new, does what it finds needful, and says what it found. */
const look = (host: SupervisionHost, launch: LaunchInput, isFirst: boolean) =>
  Effect.gen(function* () {
    const news = yield* host.news;
    const standing = { folder: host.folder, goesOnFrom: launch.goesOnFrom };
    const agent = keeperOf(launch, host);
    const ask = (prompt: string) => askWithTools(host, launch.supervisor, prompt).pipe(throughAgent({ agent, standing }));
    const putBack = yield* host.putBack;
    const { may = "fix" } = launch.supervisor;
    const prompt = [
      ...(putBack ? [putBackText(putBack)] : []),
      ...(may === "fix" && host.hasUnloaded() ? [UNLOADED] : []),
      isFirst ? briefing(launch, news, host.folder) : goingOn(news),
    ].join("\n\n");
    const { found, again_in_minutes: againInMinutes } = yield* ask(prompt).pipe(
      // What it did is done, so it is not to do all of it again for want of a well-formed answer.
      Effect.catchIf(({ signature }) => signature === "answer_does_not_fit", () => ask(ONCE_MORE)),
    );
    putBack?.wasHeard();
    return { until: news.until, found, ...(againInMinutes === undefined ? {} : { againInMinutes }) };
  });

/** The workflow of a worker that has the code of these factories. */
export const supervise = (hostOf: (factoryId: string) => SupervisionHost | undefined) =>
  workflow(SUPERVISOR_FACTORY_ID, { version: 1, input: LaunchInput, output: Launched }, (launch) =>
    Effect.gen(function* () {
      const code = codeCapability(launch.factoryId);
      // No longer than it would be before it is started again.
      const longestWait = everyMs(launch.supervisor.every) / 60_000;
      for (let looks = 1; ; looks += 1) {
        const { found, againInMinutes } = yield* step(
          `${LOOK}${looks}`,
          { needs: [code, keeperOf(launch)], timeout: LONGEST_LOOK, success: Look },
          Effect.suspend(() => {
            const host = hostOf(launch.factoryId);
            return host ? look(host, launch, looks === 1) : new StepError({ signature: "code_missing", message: `This worker does not have the code of "${launch.factoryId}"`, needs: [code] });
          }),
        );
        if (againInMinutes === undefined || looks === MOST_LOOKS) return { looks, found };
        yield* sleep(`wait-${looks}`, Duration.minutes(Math.min(againInMinutes, longestWait)));
      }
    }),
  );

/** The factory of launches. It has no arms, so its runs count for no bandit, and nobody reviews them. */
export const supervisorPlugin = definePlugin({
  id: "factorify-supervisor",
  name: "Factorify supervisor",
  factories: [
    defineFactory({
      id: SUPERVISOR_FACTORY_ID,
      name: "Supervisors",
      outputType: "application/json",
      workflow: supervise(() => undefined),
      approvalMode: "auto_approve",
      rubric: { passMark: 0, criteria: [] },
      arms: [],
    }),
  ],
});
