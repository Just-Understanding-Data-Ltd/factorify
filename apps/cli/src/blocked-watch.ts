/**
 * Ends this process when its code has blocked it. It then hears no signal and tells nobody that it is alive, so it has
 * lost its runs, and stays like that for good. Its service manager starts it anew, and the guards end its programs.
 */
import { Worker } from "node:worker_threads";
import { Effect } from "effect";

const LOOKS_PER_LIMIT = 10;

/** Runs in a thread of its own, the only place that still runs then. It counts looks and not hours, because a machine may sleep. */
const WATCH = `
const { workerData: { beats, afterMs, everyMs } } = require("node:worker_threads");
let last = -1;
let quietMs = 0;
setInterval(() => {
  const beat = Atomics.load(beats, 0);
  quietMs = beat === last ? quietMs + everyMs : 0;
  last = beat;
  if (quietMs < afterMs) return;
  try {
    require("node:fs").writeSync(2, "The code of a workflow has blocked this worker for " + Math.round(afterMs / 1000) + " s, so it ends itself\\n");
  } finally {
    process.kill(process.pid, "SIGKILL");
  }
}, everyMs);
`;

/** Watch this process until the scope closes. */
export const endWhenBlocked = (afterMs: number) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const everyMs = afterMs / LOOKS_PER_LIMIT;
      const beats = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
      const heart = setInterval(() => Atomics.add(beats, 0, 1), everyMs / 2);
      // Without its watch the worker works as well.
      const watch = new Worker(WATCH, { eval: true, execArgv: [], workerData: { beats, afterMs, everyMs } }).on("error", () => undefined);
      heart.unref();
      watch.unref();
      return { heart, watch };
    }),
    ({ heart, watch }) =>
      Effect.promise(() => {
        clearInterval(heart);
        return watch.terminate();
      }),
  );
