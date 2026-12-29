/**
 * Notices a program that has hung: it is there, and does nothing. It prints nothing, and it and all that it started
 * use next to no time of the processor. One that computes, waits for the GPU while it feeds it, or tells how far it is
 * goes on for as long as its own time limit lets it.
 */
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { Context, Duration, Effect, type Scope } from "effect";

const DEFAULT_LIMIT_MS = 20 * 60_000;
const LOOK_EVERY_MS = 30_000;
const LOOKS_PER_LIMIT = 10;
/** Less than this share of one processor is nothing: an idle program still wakes up now and then. */
const IDLE_SHARE = 0.001;
/** Long enough for a machine that is very busy. */
const PS_TIMEOUT_MS = 10_000;

/** How long a program may do nothing before it counts as hung. */
export interface HangLimit {
  /** 0 when nothing ever counts as hung. */
  readonly afterMs: number;
  /** Whether it waits for work that is done elsewhere, where its own processes do not show it. */
  readonly isWaiting?: (() => boolean) | undefined;
}

export const HangLimit = Context.Reference<HangLimit>("@factorify/provider-core/hang-watch/HangLimit", { defaultValue: () => ({ afterMs: DEFAULT_LIMIT_MS }) });

/** Seconds from [[days-]hours:]minutes:seconds, as `ps` writes the time that a process has computed. */
export const cpuSeconds = (time: string): number => {
  const [clock = "", days = "0"] = time.split("-").reverse();
  return clock.split(":").reduce((sum, part) => sum * 60 + Number(part), 0) + Number(days) * 86_400;
};

/** Linux shows the time of a process in hundredths of a second, whatever its kernel counts in. */
const TICKS_PER_SEC = 100;

/** Seconds from `/proc/<pid>/stat` of Linux: what the process has computed, for itself and in the kernel. */
export const cpuSecondsOfStat = (stat: string): number => {
  // The name of the program stands in brackets and may hold spaces and brackets of its own. After it come its state, ten other fields, and the two times.
  const fields = stat
    .slice(stat.lastIndexOf(")") + 1)
    .trim()
    .split(" ");
  return (Number(fields[11]) + Number(fields[12])) / TICKS_PER_SEC;
};

/** What to tell of a program that was stopped because it had hung. */
export const hungFor = (ms: number): string => `was stopped because it had hung: for ${Duration.format(Duration.millis(ms))} it had printed nothing and computed nothing`;

interface Process {
  readonly pid: number;
  readonly parent: number;
  readonly group: number;
  readonly cpuSec: number;
}

/** Everything that runs on this machine; undefined when that cannot be told. */
const withProcesses = (use: (processes: ReadonlyArray<Process> | undefined) => void): void => {
  execFile("ps", ["-A", "-o", "pid=,ppid=,pgid=,time="], { env: { ...process.env, LC_ALL: "C" }, timeout: PS_TIMEOUT_MS, maxBuffer: 1 << 24 }, (error, stdout) => {
    if (error !== null) return use(undefined);
    const processes = stdout.split("\n").flatMap((line) => {
      const [pid = "", parent = "", group = "", time = ""] = line.trim().split(/\s+/);
      const cpuSec = cpuSeconds(time);
      return time === "" || Number.isNaN(cpuSec) ? [] : [{ pid: Number(pid), parent: Number(parent), group: Number(group), cpuSec }];
    });
    return use(processes);
  });
};

/**
 * The `ps` of Linux tells the time of a process in whole seconds. A program that gets little of a busy machine needs longer
 * than a short limit to fill one, and so looked as if it computed nothing. Linux itself knows the time to a hundredth.
 */
const computedBy = ({ pid, cpuSec }: Process): number => {
  if (process.platform !== "linux") return cpuSec;
  try {
    const exact = cpuSecondsOfStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
    return Number.isNaN(exact) ? cpuSec : exact;
  } catch {
    // It has ended since `ps` saw it.
    return cpuSec;
  }
};

/** A program with all that it started and that started in turn, also in groups of their own. */
const familyOf = (pid: number, processes: ReadonlyArray<Process>): ReadonlyMap<number, number> => {
  const children = new Map<number, Array<Process>>();
  for (const each of processes) children.set(each.parent, [...(children.get(each.parent) ?? []), each]);
  const family = new Map<number, number>();
  const waiting = processes.filter((each) => each.pid === pid || each.group === pid);
  for (let next = waiting.pop(); next !== undefined; next = waiting.pop()) {
    if (family.has(next.pid)) continue;
    family.set(next.pid, computedBy(next));
    waiting.push(...(children.get(next.pid) ?? []));
  }
  return family;
};

/** Watch a program that was just started, and tell once when it has hung. `heard` is for each time that it prints something. */
export const watchForHang = (pid: number, { afterMs, isWaiting }: HangLimit, onHung: () => void): { readonly heard: () => void; readonly stop: () => void } => {
  if (afterMs <= 0) return { heard: () => undefined, stop: () => undefined };
  const everyMs = Math.min(LOOK_EVERY_MS, afterMs / LOOKS_PER_LIMIT);
  let quietMs = 0;
  let computedSec = 0;
  let lookedAt = performance.now();
  let before: ReadonlyMap<number, number> | undefined;
  let isOver = false;
  const startAnew = () => {
    quietMs = 0;
    computedSec = 0;
  };
  const judge = (processes: ReadonlyArray<Process> | undefined) => {
    if (isOver) return;
    const now = performance.now();
    // A machine that slept in between, or could not look for a while, has not seen the program do nothing.
    quietMs += Math.min(now - lookedAt, 2 * everyMs);
    lookedAt = now;
    const family = processes && familyOf(pid, processes);
    if (family !== undefined) for (const [each, cpuSec] of family) computedSec += Math.max(0, cpuSec - (before?.get(each) ?? 0));
    before = family;
    if (family === undefined || isWaiting?.() === true || computedSec * 1000 > afterMs * IDLE_SHARE) startAnew();
    if (quietMs < afterMs) {
      timer = setTimeout(look, everyMs);
      return;
    }
    isOver = true;
    onHung();
  };
  const look = () => withProcesses(judge);
  let timer = setTimeout(look, everyMs);
  return {
    heard: startAnew,
    stop: () => {
      isOver = true;
      clearTimeout(timer);
    },
  };
};

export interface HangWatch {
  /** Call it each time that the program prints something. */
  readonly heard: () => void;
  /** Ends when the program has hung, with how many milliseconds it had done nothing. Stopping it is up to you. */
  readonly hung: Effect.Effect<number>;
}

/** Watches a program that you start yourself, for as long as the scope is open and as `HangLimit` says. */
export const makeHangWatch = (pid: number): Effect.Effect<HangWatch, never, Scope.Scope> =>
  Effect.gen(function* () {
    const limit = yield* HangLimit;
    let tell: (() => void) | undefined;
    let hasHung = false;
    const watch = yield* Effect.acquireRelease(
      Effect.sync(() =>
        watchForHang(pid, limit, () => {
          hasHung = true;
          tell?.();
        }),
      ),
      ({ stop }) => Effect.sync(stop),
    );
    const hung = Effect.callback<number>((resume) => {
      tell = () => resume(Effect.succeed(limit.afterMs));
      if (hasHung) tell();
    });
    return { heard: watch.heard, hung };
  });
