/**
 * An agent that looks after a factory, as an ordinary typed workflow. A launch looks at what is new, and then goes on
 * looking for as long as its agent has something to wait for. All of its looks, and those of the launches before it,
 * are one conversation. It decides nothing itself: what its agent does, it does with tools, and the control plane has
 * the last word on each.
 */
import { Agent, defineFactory, definePlugin, sleep, step, StepError, throughAgent, workflow } from "@factorify/sdk";
import { everyMs } from "@factorify/sdk/factory-settings";
import { Duration, Effect } from "effect";
import type { SupervisionHost } from "./host";
import { codeCapability, LaunchInput, Launched, Look, LOOK, SUPERVISOR_FACTORY_ID } from "./launch";
import { askWithTools } from "./tools";
import { briefing, goingOn, ONCE_MORE, putBackText, UNLOADED } from "./words";

export type { SupervisionHost };

/** An agent that mends something runs tests and waits for them, so it has long. */
const LONGEST_LOOK = "3 hours";
/** A launch that has looked so often ends. The next one goes on with the conversation. */
const MOST_LOOKS = 50;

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
