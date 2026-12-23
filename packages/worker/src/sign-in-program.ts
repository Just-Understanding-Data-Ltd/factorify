/**
 * One sign-in: an agent's own login program, such as `claude auth login`, with the person who signs in elsewhere.
 * No token is read or kept. What a person needs of its output is passed on, and a code they paste goes straight to its input.
 * It always ends, by itself after a while, and says how.
 */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import type { WorkerOAuthReport } from "@factorify/application/control-plane/worker";
import { AGENT_KILL_GRACE_MS, type AgentProcess, type ProviderSignIn } from "@factorify/provider-core";
import { startGuard } from "@factorify/provider-core/guard";
import { exitCodeOf, signalGroup } from "@factorify/provider-core/node";
import { complaintIn, deviceCodeIn, lastLineOf, signInLinkIn } from "./sign-in-output";

export const SIGN_IN_LIMITS = {
  /** Until the program shows where to sign in. */
  pageMs: 60_000,
  /** Until it ends once it has a code. */
  codeMs: 60_000,
  /** The same once it has complained about the code. Some ask for it again, which nobody would see. */
  complaintMs: 5_000,
  /** For all of it. Codex waits a quarter of an hour for a person, and then says so itself. */
  totalMs: 16 * 60_000,
  /** For the last output of a program that has ended to arrive. */
  lastOutputMs: 1_000,
};
export type SignInLimits = typeof SIGN_IN_LIMITS;

const MAX_SAID_CHARS = 32_768;

/** How far a sign-in is. Each report replaces the one before it. */
export interface SignInReport extends Pick<WorkerOAuthReport, "signInUrl" | "userCode"> {
  readonly status: "awaiting_code" | "authenticated" | "failed";
  readonly detailMessage: string;
}

export interface SignInProgram {
  /** Type in the code that a person pasted. */
  readonly give: (code: string) => void;
  /** End it, with all that it started, and report nothing more. */
  readonly stop: () => void;
}

/** Start a login program. spawn throws at once for a path or variable that no program can have. */
const start = ({ bin, args, env }: AgentProcess): ChildProcessWithoutNullStreams | string => {
  try {
    const child = spawn(bin, [...args], { env, stdio: ["pipe", "pipe", "pipe"], detached: true });
    // Listen from the first moment: an "error" event nobody hears would end the worker.
    child.on("error", () => undefined);
    return child;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
};

export const startSignIn = (
  process: AgentProcess,
  { hosts, command }: Pick<ProviderSignIn, "hosts" | "command">,
  limits: SignInLimits,
  report: (report: SignInReport) => void,
): SignInProgram => {
  const child = start(process);
  const notStarted = (why: string) => report({ status: "failed", detailMessage: `${process.bin} could not be started: ${why}` });
  if (typeof child === "string" || child.pid === undefined) {
    if (typeof child === "string") notStarted(child);
    // It says why a moment later. When no more files may be opened, it has no streams either.
    else child.once("error", ({ message }) => notStarted(message));
    return { give: () => undefined, stop: () => undefined };
  }

  const guard = startGuard(child, AGENT_KILL_GRACE_MS);
  // Without its guard the program works as well.
  guard.on("error", () => undefined);

  /** Since it started, or since it was given a code: what counts then is what it says of that. */
  let said = { stdout: "", stderr: "" };
  let pasted: string | undefined;
  let page: string | undefined;
  let code: string | undefined;
  /** It has ended by itself, and its last output may still be on its way. */
  let isEnding = false;
  let isOver = false;
  let waiting: ReturnType<typeof setTimeout> | undefined;

  const stop = () => {
    if (isOver) return;
    isOver = true;
    clearTimeout(waiting);
    clearTimeout(total);
    guard.kill("SIGKILL");
    // With everything it started: it has nothing to tidy, and the worker may be about to end.
    if (child.exitCode === null && child.signalCode === null) signalGroup(child, "SIGKILL");
  };
  const end = (status: "authenticated" | "failed", detailMessage: string) => {
    if (isOver) return;
    stop();
    report({ status, detailMessage });
  };
  const fail = (otherwise: string) => {
    const complaint = complaintIn(said, pasted);
    const last = lastLineOf(said, pasted);
    end("failed", complaint === undefined ? `${otherwise}${last === undefined ? "" : ` It last said "${last}".`}` : `Signing in failed: ${complaint}.`);
  };
  /** Give up on it, unless it gets further first. */
  const within = (ms: number, otherwise: string) => {
    clearTimeout(waiting);
    waiting = setTimeout(() => fail(otherwise), ms);
  };
  const total = setTimeout(() => end("failed", "Nobody finished this sign-in in time. Start it again."), limits.totalMs);
  within(limits.pageMs, `${command} showed no page to sign in on.`);

  const listen = (stream: "stdout" | "stderr") => (text: string) => {
    said[stream] = (said[stream] + text).slice(-MAX_SAID_CHARS);
    if (isEnding || isOver) return;
    if (pasted !== undefined) {
      if (complaintIn(said, pasted) !== undefined) within(limits.complaintMs, "");
      return;
    }
    // Looked for again each time, as the end of a link may come with the next piece.
    const foundPage = signInLinkIn(said.stdout, hosts) ?? signInLinkIn(said.stderr, hosts) ?? page;
    const foundCode = deviceCodeIn(said.stdout) ?? deviceCodeIn(said.stderr) ?? code;
    if (foundPage === page && foundCode === code) return;
    [page, code] = [foundPage, foundCode];
    clearTimeout(waiting);
    report({
      status: "awaiting_code",
      signInUrl: page ?? null,
      userCode: code ?? null,
      detailMessage: code === undefined ? "Open the sign-in page. If it gives you a code, paste it here." : `Open the sign-in page and enter the code ${code}.`,
    });
  };
  child.stdout.setEncoding("utf8").on("data", listen("stdout"));
  child.stderr.setEncoding("utf8").on("data", listen("stderr"));
  // One that has ended raises EPIPE when a code is pasted. Its end reports that.
  child.stdin.on("error", () => undefined);

  child.on("exit", (exited, signal) => {
    if (isOver) return;
    isEnding = true;
    // The number of its group may be another program's soon.
    guard.kill("SIGKILL");
    const exitCode = exitCodeOf(exited, signal);
    if (exitCode === 0) {
      end("authenticated", "Signed in.");
      return;
    }
    // Only so long, as something that it started, such as a browser, may hold its output open.
    const otherwise = `${command} ended with exit code ${exitCode} before anyone was signed in.`;
    within(limits.lastOutputMs, otherwise);
    child.on("close", () => fail(otherwise));
  });

  return {
    give: (text) => {
      if (isEnding || isOver || !child.stdin.writable) return;
      // A code may have been copied over two lines.
      pasted = text.replace(/\s+/gu, "");
      said = { stdout: "", stderr: "" };
      child.stdin.write(`${pasted}\n`);
      within(limits.codeMs, `${command} did not say whether it took the code.`);
    },
    stop,
  };
};
