/**
 * Signing in to agents from the workbench, and saying who is signed in. The control plane hands out each sign-in as
 * something to do, and is told how far it is until it has heard how it ended.
 */
import { mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { type ProviderHost, untilAborted } from "@factorify/provider-core";
import { folderAt } from "@factorify/provider-core/node";
import { AGENT_PROVIDERS, providerForProtocol } from "@factorify/provider-registry";
import { Clock, Effect, Result, Semaphore } from "effect";
import { type ControlPlaneClient, isTransient, type ProviderInstanceRef } from "./client";
import { makeModelReporter } from "./instance-models";
import { SIGN_IN_LIMITS, type SignInProgram, type SignInReport, startSignIn } from "./sign-in-program";

/** Where agents keep their settings and sessions when they must not touch the user's own home. */
const ISOLATED_HOME = join(tmpdir(), "factorify-harness-home");

/** This machine, as a provider sees it. */
export const thisHost = (): ProviderHost => ({ env: process.env, home: homedir(), isolatedHome: ISOLATED_HOME });

/** The agents whose programs a shell with this environment would find, and the ones it would not. */
export const findAgents = (env: ProviderHost["env"]) =>
  // One without a sign-in is a service, with no program to look for.
  Effect.partition(
    AGENT_PROVIDERS.filter(({ signIn }) => signIn !== undefined),
    (provider) =>
      Effect.flatMap(provider.isPresent({ setup: {}, host: { ...thisHost(), env } }), (present) =>
        present ? Effect.succeed(provider.info.id) : Effect.fail(provider.info.id),
      ),
  ).pipe(Effect.map(([found, missing]) => ({ found, missing })));

type OAuthClient = Pick<ControlPlaneClient, "pollOAuthFlows" | "updateOAuthFlow" | "resolveProviderCredential">;
type PendingFlow = Effect.Success<ReturnType<OAuthClient["pollOAuthFlows"]>>["pendingFlows"][number];

export const OAUTH_LIMITS = {
  ...SIGN_IN_LIMITS,
  /** Between two looks at who is signed in, which a person may have changed in a terminal. */
  lookAgainMs: 10 * 60_000,
  /** The same when the control plane could not be told. */
  lookAfterAFailureMs: 60_000,
};

/** What an older control plane, which does not name its providers, has in any case. */
const BUILT_IN: ReadonlyArray<ProviderInstanceRef> = AGENT_PROVIDERS.map(({ info }) => ({ providerId: info.id, protocol: info.protocol, revision: "" }));

/** Runs the work unless the last one is still under way. */
const unlessBusy = () => {
  const busy = Semaphore.makeUnsafe(1);
  return (work: Effect.Effect<void>): Effect.Effect<void> => Effect.asVoid(busy.withPermitsIfAvailable(1)(work));
};

interface Look {
  readonly revision: string;
  /** When to look again. */
  readonly until: number;
  /** What the control plane was told; undefined when that was nothing. */
  readonly told: string | undefined;
}

/** Says who is signed in to each provider whose program is here: at first, and when that or the provider's settings have changed. */
const makeSignInReporter = (client: OAuthClient, limits: typeof OAUTH_LIMITS, stopping: AbortSignal) => {
  const looks = new Map<string, Look>();
  const inTurn = unlessBusy();

  const look = ({ providerId, protocol, revision }: ProviderInstanceRef): Effect.Effect<void> =>
    Effect.gen(function* () {
      const provider = providerForProtocol(protocol);
      const now = yield* Clock.currentTimeMillis;
      const last = looks.get(providerId);
      if (provider?.signIn === undefined || (last?.revision === revision && now < last.until)) return;
      const told = last?.revision === revision ? last.told : undefined;
      const begun: Look = { revision, until: now + limits.lookAfterAFailureMs, told };
      looks.set(providerId, begun);

      const host = thisHost();
      const { homePath, binaryPath } = yield* client.resolveProviderCredential(providerId);
      let answer: string | undefined;
      // The program is asked about its default home. With another home, or as another program, it has another account.
      if (!homePath && !binaryPath && (yield* provider.isPresent({ setup: {}, host }))) {
        const status = yield* provider.signIn.status(host);
        answer = JSON.stringify(status);
        if (answer !== told) yield* client.updateOAuthFlow({ providerStatuses: [{ providerId, ...status }] });
      }
      // Unless a sign-in has ended meanwhile, of which this look may not know.
      if (looks.get(providerId) === begun) looks.set(providerId, { revision, until: now + limits.lookAgainMs, told: answer });
    }).pipe(
      Effect.catch((err) => Effect.logDebug(`Could not say who is signed in to ${providerId}: ${err.message}`)),
      Effect.catchDefect((defect) => Effect.logError(`Could not look at who is signed in to ${providerId}`, String(defect))),
    );

  return {
    /** Look at the next poll, whatever was told before. */
    forget: (providerId: string) => void looks.delete(providerId),
    // Two at a time: this is not what the machine is for.
    lookAt: (instances: ReadonlyArray<ProviderInstanceRef>): Effect.Effect<void> =>
      inTurn(Effect.forEach(instances, look, { concurrency: 2, discard: true }).pipe(Effect.raceFirst(untilAborted(stopping)))),
  };
};

/** An account of its own begins with a new folder, and Codex refuses one that is not there. */
const makeSettingsFolder = (homePath: string, { home }: ProviderHost): Effect.Effect<void, string> => {
  const folder = folderAt(homePath, home);
  return Effect.try({
    try: () => void mkdirSync(folder, { recursive: true, mode: 0o700 }),
    catch: (cause) => `The settings folder ${folder} could not be made: ${cause instanceof Error ? cause.message : String(cause)}`,
  });
};

/** A sign-in that the control plane has not yet heard the end of. */
interface SignIn {
  readonly providerId: string | undefined;
  /** Absent when it could not be started, or was lost. */
  program: SignInProgram | undefined;
  /** How far it is. Only the latest counts, so what was not heard before is not told any more. */
  latest: SignInReport | undefined;
  heard: SignInReport | undefined;
  isTelling: boolean;
}

export const createWorkerOAuthManager = (client: OAuthClient, workerId: string, runBg: (effect: Effect.Effect<void>) => void, limits = OAUTH_LIMITS) => {
  const signIns = new Map<string, SignIn>();
  const stopping = new AbortController();
  const reportModels = makeModelReporter(client, workerId, thisHost(), stopping.signal);
  const { forget, lookAt } = makeSignInReporter(client, limits, stopping.signal);
  // Else a sign-in that one poll brought would look lost to the next.
  const inTurn = unlessBusy();

  const drop = (flowId: string) => {
    const signIn = signIns.get(flowId);
    signIn?.program?.stop();
    signIns.delete(flowId);
    // However it ended, somebody else may be signed in now.
    if (signIn?.providerId !== undefined) forget(signIn.providerId);
  };

  /** Tell the control plane how far a sign-in is, unless it knows. One call at a time, so that they arrive in order. */
  const tell = (flowId: string): Effect.Effect<void> =>
    Effect.suspend(() => {
      const signIn = signIns.get(flowId);
      const report = signIn?.latest;
      if (signIn === undefined || report === undefined || signIn.isTelling || signIn.heard === report) return Effect.void;
      signIn.isTelling = true;
      return client.updateOAuthFlow({ flowId, ...report }).pipe(
        // What it refuses for good it will not take later either.
        Effect.catchIf((error) => !isTransient(error), () => Effect.void),
        Effect.ensuring(Effect.sync(() => (signIn.isTelling = false))),
        Effect.flatMap(() => {
          signIn.heard = report;
          if (report.status !== "awaiting_code") drop(flowId);
          return tell(flowId);
        }),
        // The next poll tells it again.
        Effect.ignore,
      );
    });

  const open = (flowId: string, providerId?: string) => {
    const signIn: SignIn = { providerId, program: undefined, latest: undefined, heard: undefined, isTelling: false };
    signIns.set(flowId, signIn);
    const report = (progress: SignInReport) => {
      signIn.latest = progress;
      runBg(tell(flowId));
    };
    return { signIn, report, fail: (detailMessage: string) => report({ status: "failed", detailMessage }) };
  };

  const begin = ({ flowId, providerId, protocol, homePath, binaryPath }: PendingFlow): Effect.Effect<void> =>
    Effect.gen(function* () {
      const { signIn, report, fail } = open(flowId, providerId);
      const provider = providerForProtocol(protocol);
      if (provider?.signIn === undefined) {
        fail(`"${protocol}" has no sign-in: set its base URL and API key instead.`);
        return;
      }
      const setup = { homePath: homePath ?? undefined, binaryPath: binaryPath ?? undefined };
      const host = thisHost();
      const process = provider.signIn.login?.(setup, host);
      if (process === undefined) {
        fail(`This sign-in asks questions that need somebody at the worker: run "${provider.signIn.command}" there.`);
        return;
      }
      if (!(yield* provider.isPresent({ setup, host }))) {
        fail(`${process.bin} is not installed on this worker's machine.`);
        return;
      }
      const folder = yield* Effect.result(homePath ? makeSettingsFolder(homePath, host) : Effect.void);
      if (Result.isFailure(folder)) fail(folder.failure);
      else signIn.program = startSignIn(process, provider.signIn, limits, report);
    });

  const drive = Effect.gen(function* () {
    const poll = yield* client.pollOAuthFlows().pipe(Effect.orElseSucceed(() => null));
    if (poll === null) return;
    // Programs take seconds to answer, and a sign-in must not wait for them.
    runBg(reportModels(poll.instances ?? []));
    runBg(lookAt(poll.instances ?? BUILT_IN));

    const { pendingFlows, submittedCodes, cancelledFlowIds, openFlowIds } = poll;
    for (const flowId of signIns.keys()) {
      if (cancelledFlowIds.includes(flowId) || openFlowIds?.includes(flowId) === false) drop(flowId);
    }
    for (const { flowId, code } of submittedCodes) signIns.get(flowId)?.program?.give(code);
    yield* Effect.forEach(pendingFlows, (flow) => (signIns.has(flow.flowId) ? Effect.void : begin(flow)), { discard: true });
    for (const flowId of new Set([...submittedCodes.map((each) => each.flowId), ...(openFlowIds ?? [])])) {
      if (!signIns.has(flowId)) open(flowId).fail("The worker was started again during this sign-in. Start the sign-in again.");
    }
    for (const flowId of signIns.keys()) runBg(tell(flowId));
  });

  return {
    pollAndDrive: (): Effect.Effect<void> =>
      inTurn(drive).pipe(
        // Runs from a timer with `void runPromise`: a defect here must be logged, never exit the worker.
        Effect.catchDefect((defect) => Effect.logError("OAuth poll failed unexpectedly", String(defect))),
      ),
    stopAll: () => {
      stopping.abort();
      for (const { program } of signIns.values()) program?.stop();
      signIns.clear();
    },
  };
};
