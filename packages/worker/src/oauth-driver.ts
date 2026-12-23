import { type ChildProcess, type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkerOAuthReport } from "@factorify/application/control-plane/worker";
import { AGENT_KILL_GRACE_MS, type AgentProcess, type ProviderHost, type SignInStatus } from "@factorify/provider-core";
import { startGuard } from "@factorify/provider-core/guard";
import { signalGroup } from "@factorify/provider-core/node";
import { AGENT_PROVIDERS, providerForProtocol } from "@factorify/provider-registry";
import { Effect } from "effect";
import type { ControlPlaneClient } from "./client";
import { makeModelReporter } from "./instance-models";

/**
 * Signing in to agents from the workbench. No token is read or kept: the provider's own program
 * (such as `claude auth login`) does the work. Only its sign-in links on the provider's own sites and
 * its device codes are passed on, and a code the operator pastes goes straight to its stdin.
 */

/** Where agents keep their settings and sessions when they must not touch the user's own home. */
const ISOLATED_HOME = join(tmpdir(), "factorify-harness-home");

/** This machine, as a provider sees it. */
export const thisHost = (): ProviderHost => ({ env: process.env, home: homedir(), isolatedHome: ISOLATED_HOME });

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const ANSI_ESCAPE = new RegExp(`${ESC}(?:\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|\\[[0-9;?]*[ -/]*[@-~])`, "gu");
const HTTPS_TOKEN = /https:\/\/\S+/gu;
const TRAILING_PUNCT = /[.,;:!?)>\]"']+$/u;
const DEVICE_CODE_RE = /\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/;

const isOn = (hostname: string, sites: ReadonlyArray<string>): boolean =>
  sites.some((site) => hostname === site || hostname.endsWith(`.${site}`));

const extractValidatedSignInUrl = (raw: string, sites: ReadonlyArray<string>): string | undefined => {
  const cleaned = raw.replace(ANSI_ESCAPE, "");
  for (const match of cleaned.matchAll(HTTPS_TOKEN)) {
    const candidate = match[0].replace(TRAILING_PUNCT, "");
    if (candidate.length > 4096) continue;
    try {
      const parsed = new URL(candidate);
      if (
        parsed.protocol === "https:" &&
        !parsed.username &&
        !parsed.password &&
        isOn(parsed.hostname, sites)
      ) {
        return candidate;
      }
    } catch {
      // Ignore malformed URL tokens
    }
  }
  return undefined;
};

const extractDeviceUserCode = (raw: string): string | undefined => {
  return DEVICE_CODE_RE.exec(raw.replace(ANSI_ESCAPE, ""))?.[1];
};

/** Whether each of these agents is signed in on this machine by default, without reading any ~/Desktop symlink or secret. */
export const probeLocalProviderOAuthStatuses = (asks: (providerId: string) => Effect.Effect<boolean>): Effect.Effect<ReadonlyArray<SignInStatus & { readonly providerId: string }>> =>
  Effect.forEach(
    AGENT_PROVIDERS.flatMap(({ info, signIn }) => (signIn ? [{ providerId: info.id, signIn }] : [])),
    ({ providerId, signIn }) =>
      Effect.flatMap(asks(providerId), (asked) =>
        asked ? Effect.map(signIn.status(thisHost()), (status) => [{ providerId, ...status }]) : Effect.succeed([]),
      ),
    { concurrency: "unbounded" },
  ).pipe(Effect.map((statuses) => statuses.flat()));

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

interface ActiveLoginProc {
  readonly child: ChildProcess;
  readonly guard: ChildProcess;
  readonly timer: ReturnType<typeof setTimeout>;
}

/** Start a login CLI. spawn throws at once for an invalid path or env; a missing program is an "error" event later. */
const spawnLogin = (
  { bin, args, env }: AgentProcess,
): Effect.Effect<ChildProcessWithoutNullStreams, string> =>
  Effect.try({
    try: () => {
      const child = spawn(bin, [...args], { env, stdio: ["pipe", "pipe", "pipe"], detached: true });
      // Listen from the first moment: an "error" event nobody hears would crash the worker.
      child.on("error", () => undefined);
      return child;
    },
    catch: (err) => (err instanceof Error ? err.message : String(err)),
  });

export const createWorkerOAuthManager = (
  client: Pick<ControlPlaneClient, "pollOAuthFlows" | "updateOAuthFlow" | "resolveProviderCredential">,
  workerId: string,
  runBg: (effect: Effect.Effect<void>) => void,
) => {
  const active = new Map<string, ActiveLoginProc>();
  const stopping = new AbortController();
  const reportModels = makeModelReporter(client, workerId, thisHost(), stopping.signal);
  const decoder = new TextDecoder();

  const cleanup = (flowId: string) => {
    const entry = active.get(flowId);
    if (!entry) return;
    clearTimeout(entry.timer);
    active.delete(flowId);
    entry.guard.kill("SIGKILL");
    // With everything it started. It has nothing to tidy, and the worker may be about to exit.
    if (entry.child.exitCode === null && entry.child.signalCode === null) signalGroup(entry.child, "SIGKILL");
  };

  /** A provider can say who is signed in only for its default home and program: with others, that is another account. */
  const usesDefaults = (providerId: string): Effect.Effect<boolean> =>
    client.resolveProviderCredential(providerId).pipe(
      Effect.map(({ homePath, binaryPath }) => !homePath && !binaryPath),
      Effect.orElseSucceed(() => false),
    );

  const reportStatuses = (): Effect.Effect<void> =>
    probeLocalProviderOAuthStatuses(usesDefaults).pipe(
      Effect.flatMap((providerStatuses) => client.updateOAuthFlow({ providerStatuses }).pipe(Effect.ignore)),
      Effect.ignore,
    );

  const pollAndDrive = (): Effect.Effect<void> =>
    Effect.gen(function* () {
      const poll = yield* client.pollOAuthFlows().pipe(Effect.orElseSucceed(() => null));
      if (!poll) return;
      // Programs take seconds to answer, and a sign-in must not wait for them.
      runBg(reportModels(poll.instances ?? []));

      for (const flowId of poll.cancelledFlowIds) {
        cleanup(flowId);
      }

      for (const item of poll.submittedCodes) {
        const entry = active.get(item.flowId);
        if (entry?.child.stdin && !entry.child.stdin.destroyed) {
          entry.child.stdin.write(`${item.code.trim()}\n`);
        }
      }

      for (const flow of poll.pendingFlows) {
        if (active.has(flow.flowId)) continue;
        const { flowId } = flow;
        const report = (progress: WorkerOAuthReport) => client.updateOAuthFlow({ flowId, ...progress }).pipe(Effect.ignore);
        const failed = (detailMessage: string) => runBg(report({ status: "failed", detailMessage }));
        const signIn = providerForProtocol(flow.protocol)?.signIn;
        const spec = signIn?.login?.({ homePath: flow.homePath ?? undefined, binaryPath: flow.binaryPath ?? undefined }, thisHost());
        if (signIn === undefined || spec === undefined) {
          failed(
            signIn === undefined
              ? `"${flow.protocol}" has no sign-in: set its base URL and API key instead.`
              : `This sign-in asks questions that need somebody at the worker: run "${signIn.command}" there.`,
          );
          continue;
        }
        const started = yield* spawnLogin(spec).pipe(Effect.result);
        if (started._tag === "Failure") {
          failed(`Failed to start ${spec.bin}: ${started.failure}`);
          continue;
        }
        const child = started.success;
        // A login CLI that has exited raises EPIPE when a code is pasted; its exit handler reports it.
        child.stdin.on("error", () => undefined);

        let foundUrl: string | undefined;
        let foundCode: string | undefined;
        let combined = "";

        const handleChunk = (chunk: Uint8Array) => {
          // What it started may go on writing after it has ended.
          if (active.get(flowId)?.child !== child) return;
          combined += decoder.decode(chunk, { stream: true });
          const url = extractValidatedSignInUrl(combined, signIn.hosts);
          const userCode = extractDeviceUserCode(combined);
          if ((url && url !== foundUrl) || (userCode && userCode !== foundCode)) {
            foundUrl = url ?? foundUrl;
            foundCode = userCode ?? foundCode;
            runBg(
              report({
                status: "awaiting_code",
                signInUrl: foundUrl ?? null,
                userCode: foundCode ?? null,
                detailMessage: foundCode
                  ? `Open the sign-in link and enter device code ${foundCode}.`
                  : "Open the sign-in link in your browser. If prompted with a one-time code, paste it below.",
              }),
            );
          }
        };

        child.stdout.on("data", handleChunk);
        child.stderr.on("data", handleChunk);

        child.on("error", (err) => {
          cleanup(flowId);
          failed(`Failed to start ${spec.bin}: ${err.message}`);
        });

        // Not "close", which waits for whatever holds its output, such as a browser that it opened.
        child.on("exit", (code) => {
          cleanup(flow.flowId);
          const ok = code === 0;
          runBg(
            client
              .updateOAuthFlow({
                flowId: flow.flowId,
                status: ok ? "authenticated" : "failed",
                detailMessage: ok
                  ? `Signed in via ${spec.bin} OAuth.`
                  : `${spec.bin} sign-in exited with code ${code ?? 1}.`,
              })
              .pipe(
                Effect.flatMap(() => reportStatuses()),
                Effect.ignore,
              ),
          );
        });

        const timer = setTimeout(() => {
          cleanup(flowId);
          failed("OAuth sign-in timed out after 5 minutes. Start sign-in again.");
        }, 300_000);

        const guard = startGuard(child, AGENT_KILL_GRACE_MS);
        guard.on("error", () => undefined);
        active.set(flowId, { child, guard, timer });
      }
    }).pipe(
      // Runs from a timer with `void runPromise`: a defect here must be logged, never exit the worker.
      Effect.catchDefect((defect) => Effect.logError("OAuth poll failed unexpectedly", String(defect))),
    );

  return {
    reportStatuses,
    pollAndDrive,
    stopAll: () => {
      stopping.abort();
      for (const flowId of active.keys()) cleanup(flowId);
    },
  };
};
