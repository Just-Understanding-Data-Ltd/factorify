import { type ChildProcess, type ChildProcessWithoutNullStreams, execFile, spawn } from "node:child_process";
import { homedir } from "node:os";
import {
  type AgentProcess,
  buildSanitizedOAuthEnv,
  CLI_AGENT_PROVIDERS,
  findAgentProvider,
  loginProcess,
  type SignInStatus,
} from "@tx-agent-kit/application/control-plane/worker";
import { Effect } from "effect";
import type { ControlPlaneClient } from "./client";

/**
 * T3-Code-inspired interactive OAuth sign-in driver & provider auth status prober.
 * Never reads or stores raw OAuth tokens in Factorify: delegates sign-in to the native CLI
 * (`claude auth login`, `codex login --device-auth`, `agy login`, `pi auth login`), extracts
 * only validated HTTPS sign-in URLs / device codes, and forwards any user-pasted one-time code
 * directly to the CLI's stdin.
 */

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const ANSI_ESCAPE = new RegExp(`${ESC}(?:\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|\\[[0-9;?]*[ -/]*[@-~])`, "gu");
const HTTPS_TOKEN = /https:\/\/\S+/gu;
const TRAILING_PUNCT = /[.,;:!?)>\]"']+$/u;
const DEVICE_CODE_RE = /\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/;

const ALLOWED_SIGN_IN_HOSTS =
  /(?:^|\.)(?:claude\.ai|claude\.com|anthropic\.com|auth\.openai\.com|chatgpt\.com|openai\.com|accounts\.google\.com|google\.com)$/u;

const extractValidatedSignInUrl = (raw: string): string | undefined => {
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
        ALLOWED_SIGN_IN_HOSTS.test(parsed.hostname)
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
  const cleaned = raw.replace(ANSI_ESCAPE, "");
  const m = DEVICE_CODE_RE.exec(cleaned);
  return m?.[1];
};

const runQuickCommand = (bin: string, args: ReadonlyArray<string>): Effect.Effect<{ readonly code: number; readonly stdout: string }> =>
  Effect.callback((resume) => {
    execFile(bin, [...args], { env: buildSanitizedOAuthEnv(process.env), timeout: 6_000 }, (err, stdout) => {
      const code = err && "code" in err && typeof err.code === "number" ? err.code : err ? 1 : 0;
      resume(Effect.succeed({ code, stdout }));
    });
  });

/** Whether each agent CLI on this machine is signed in, without reading any ~/Desktop symlink or secret. */
export const probeLocalProviderOAuthStatuses = (): Effect.Effect<ReadonlyArray<SignInStatus & { readonly providerId: string }>> =>
  Effect.forEach(
    CLI_AGENT_PROVIDERS,
    ({ providerId, signInStatus }) => signInStatus(homedir(), runQuickCommand).pipe(Effect.map((status) => ({ providerId, ...status }))),
    { concurrency: "unbounded" },
  );

interface ActiveLoginProc {
  readonly flowId: string;
  readonly providerId: string;
  readonly child: ChildProcess;
  readonly timer: ReturnType<typeof setTimeout>;
}

/** Start a login CLI. spawn throws at once for an invalid path or env; a missing program is an "error" event later. */
const spawnLogin = (
  { bin, args, env }: AgentProcess,
): Effect.Effect<ChildProcessWithoutNullStreams, string> =>
  Effect.try({
    try: () => {
      const child = spawn(bin, [...args], { env, stdio: ["pipe", "pipe", "pipe"] });
      // Listen from the first moment: an "error" event nobody hears would crash the worker.
      child.on("error", () => undefined);
      return child;
    },
    catch: (err) => (err instanceof Error ? err.message : String(err)),
  });

export const createWorkerOAuthManager = (
  client: Pick<ControlPlaneClient, "pollOAuthFlows" | "updateOAuthFlow">,
  workerId: string,
  runBg: (effect: Effect.Effect<void>) => void,
) => {
  const active = new Map<string, ActiveLoginProc>();
  const decoder = new TextDecoder();

  const cleanup = (flowId: string) => {
    const entry = active.get(flowId);
    if (!entry) return;
    clearTimeout(entry.timer);
    active.delete(flowId);
    if (!entry.child.killed) {
      try {
        entry.child.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
  };

  const reportStatuses = (): Effect.Effect<void> =>
    probeLocalProviderOAuthStatuses().pipe(
      Effect.flatMap((providerStatuses) => client.updateOAuthFlow({ providerStatuses }).pipe(Effect.ignore)),
      Effect.ignore,
    );

  const pollAndDrive = (): Effect.Effect<void> =>
    Effect.gen(function* () {
      const poll = yield* client.pollOAuthFlows(workerId).pipe(Effect.orElseSucceed(() => null));
      if (!poll) return;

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
        const provider = findAgentProvider(flow.protocol);
        if (provider?.kind !== "cli") {
          runBg(
            client
              .updateOAuthFlow({
                flowId: flow.flowId,
                status: "failed",
                detailMessage: `"${flow.protocol}" has no sign-in: set its base URL and API key instead.`,
              })
              .pipe(Effect.ignore),
          );
          continue;
        }
        const spec = loginProcess(provider, { homePath: flow.homePath ?? undefined, binaryPath: flow.binaryPath ?? undefined }, process.env);
        const started = yield* spawnLogin(spec).pipe(Effect.result);
        if (started._tag === "Failure") {
          runBg(
            client
              .updateOAuthFlow({
                flowId: flow.flowId,
                status: "failed",
                detailMessage: `Failed to start ${spec.bin}: ${started.failure}`,
              })
              .pipe(Effect.ignore),
          );
          continue;
        }
        const child = started.success;
        // A login CLI that has exited raises EPIPE when a code is pasted; its exit handler reports it.
        child.stdin.on("error", () => undefined);

        let foundUrl: string | undefined;
        let foundCode: string | undefined;
        let combined = "";

        const handleChunk = (chunk: Uint8Array) => {
          combined += decoder.decode(chunk, { stream: true });
          const url = extractValidatedSignInUrl(combined);
          const userCode = extractDeviceUserCode(combined);
          if ((url && url !== foundUrl) || (userCode && userCode !== foundCode)) {
            foundUrl = url ?? foundUrl;
            foundCode = userCode ?? foundCode;
            runBg(
              client
                .updateOAuthFlow({
                  flowId: flow.flowId,
                  status: "awaiting_code",
                  signInUrl: foundUrl ?? null,
                  userCode: foundCode ?? null,
                  detailMessage: foundCode
                    ? `Open the sign-in link and enter device code ${foundCode}.`
                    : "Open the sign-in link in your browser. If prompted with a one-time code, paste it below.",
                })
                .pipe(Effect.ignore),
            );
          }
        };

        child.stdout.on("data", handleChunk);
        child.stderr.on("data", handleChunk);

        child.on("error", (err) => {
          cleanup(flow.flowId);
          runBg(
            client
              .updateOAuthFlow({
                flowId: flow.flowId,
                status: "failed",
                detailMessage: `Failed to start ${spec.bin}: ${err.message}`,
              })
              .pipe(Effect.ignore),
          );
        });

        child.on("close", (code) => {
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
          cleanup(flow.flowId);
          runBg(
            client
              .updateOAuthFlow({
                flowId: flow.flowId,
                status: "failed",
                detailMessage: "OAuth sign-in timed out after 5 minutes. Start sign-in again.",
              })
              .pipe(Effect.ignore),
          );
        }, 300_000);

        active.set(flow.flowId, { flowId: flow.flowId, providerId: flow.providerId, child, timer });
      }
    }).pipe(
      // Runs from a timer with `void runPromise`: a defect here must be logged, never exit the worker.
      Effect.catchDefect((defect) => Effect.logError("OAuth poll failed unexpectedly", String(defect))),
    );

  return {
    reportStatuses,
    pollAndDrive,
    stopAll: () => {
      const ids = Array.from(active.keys());
      for (const flowId of ids) {
        cleanup(flowId);
      }
    },
  };
};
