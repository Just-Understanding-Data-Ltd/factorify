/**
 * What the processes of this machine have open, and the folders they work in. A place that holds any of it stays.
 * When the list cannot be had whole, or does not hold the worker itself, it is not trusted, and nothing is removed.
 * Only processes that this user may look at are seen: what other users keep open in a folder of this user is not.
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";

export interface OpenFiles {
  /** What is open, and the folders processes work in, as paths. Whatever lies in a place, or is it, is open. */
  readonly paths: ReadonlyArray<string>;
  /** `dev:ino` of each, which still finds a file that was moved or has another name. */
  readonly ids: ReadonlySet<string>;
}

export type Inventory = { readonly open: OpenFiles } | { readonly problem: string };

const idOf = (dev: string, ino: string): string | undefined => {
  try {
    return `${BigInt(dev)}:${BigInt(ino)}`;
  } catch {
    return undefined;
  }
};

/** Reads what `lsof -F pDin0` prints: each field ends with a NUL, and each set of fields with a line break. */
export const readLsof = (output: string, workerPid: number): Inventory => {
  const paths: Array<string> = [];
  const ids = new Set<string>();
  const pids = new Set<number>();
  let dev: string | undefined;
  let ino: string | undefined;
  for (const raw of output.split("\0")) {
    const field = raw.replace(/^\n+/, "");
    const value = field.slice(1);
    switch (field.charAt(0)) {
      case "p":
        pids.add(Number(value));
        dev = undefined;
        ino = undefined;
        break;
      case "f":
        dev = undefined;
        ino = undefined;
        break;
      case "D":
        dev = value;
        break;
      case "i":
        ino = value;
        break;
      case "n": {
        if (value.startsWith("/")) paths.push(value.replace(/ \(deleted\)$/, ""));
        const id = dev === undefined || ino === undefined ? undefined : idOf(dev, ino);
        if (id !== undefined) ids.add(id);
        break;
      }
      default:
        break;
    }
  }
  if (!pids.has(workerPid)) return { problem: `lsof did not list the worker (process ${workerPid}), so its list of open files cannot be trusted` };
  return { open: { paths: [...paths].sort(), ids } };
};

const LSOF = ["/usr/sbin/lsof", "/usr/bin/lsof", "lsof"];

/** On macOS: lsof, which says of every process what it has open. Its exit code is not trusted, since it is 1 whenever one file could not be read. */
const lsofInventory = (workerPid: number): Inventory => {
  for (const bin of LSOF) {
    const ran = spawnSync(bin, ["-n", "-P", "-w", "-F", "pDin0"], { encoding: "utf8", maxBuffer: 1 << 30, timeout: 180_000 });
    if (ran.error !== undefined && "code" in ran.error && ran.error.code === "ENOENT") continue;
    if (ran.error !== undefined || ran.signal !== null) return { problem: `lsof did not finish: ${ran.error?.message ?? `stopped by ${ran.signal}`}` };
    return readLsof(ran.stdout, workerPid);
  }
  return { problem: "lsof is not installed, so open files cannot be listed" };
};

/** On Linux: the links of each process under /proc, and the files it has mapped. */
export const procInventory = (workerPid: number, proc = "/proc"): Inventory => {
  const paths: Array<string> = [];
  const ids = new Set<string>();
  let sawWorker = false;
  const note = (link: string) => {
    try {
      const target = readlinkSync(link);
      if (target.startsWith("/")) paths.push(target.replace(/ \(deleted\)$/, ""));
      const { dev, ino } = statSync(link, { bigint: true });
      ids.add(`${dev}:${ino}`);
    } catch {
      // Gone meanwhile, or another user's.
    }
  };
  let pids: ReadonlyArray<string>;
  try {
    pids = readdirSync(proc).filter((name) => /^\d+$/.test(name));
  } catch {
    return { problem: `${proc} cannot be read, so open files cannot be listed` };
  }
  for (const pid of pids) {
    const base = `${proc}/${pid}`;
    note(`${base}/cwd`);
    note(`${base}/exe`);
    let fds: ReadonlyArray<string> = [];
    try {
      fds = readdirSync(`${base}/fd`);
    } catch {
      continue;
    }
    if (Number(pid) === workerPid && fds.length > 0) sawWorker = true;
    for (const fd of fds) note(`${base}/fd/${fd}`);
    try {
      for (const line of readFileSync(`${base}/maps`, "utf8").split("\n")) {
        const at = line.indexOf("/");
        if (at > 0) paths.push(line.slice(at).replace(/ \(deleted\)$/, ""));
      }
    } catch {
      // A process may end while it is read.
    }
  }
  if (!sawWorker) return { problem: `the open files of the worker (process ${workerPid}) could not be read under ${proc}, so those of the others cannot be trusted` };
  return { open: { paths: [...new Set(paths)].sort(), ids } };
};

/** What is open on this machine now. */
export const openFilesNow = (workerPid: number): Inventory => (process.platform === "linux" ? procInventory(workerPid) : lsofInventory(workerPid));

/** Where `key` is, or would be, in sorted paths. */
const lowerBound = (paths: ReadonlyArray<string>, key: string): number => {
  let low = 0;
  let high = paths.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((paths[middle] ?? "") < key) low = middle + 1;
    else high = middle;
  }
  return low;
};

/** Whether an open path is the place or lies in it. The paths are sorted, so those in it come together. */
export const isOpenIn = ({ paths }: OpenFiles, place: string): boolean =>
  paths[lowerBound(paths, place)] === place || (paths[lowerBound(paths, `${place}/`)] ?? "").startsWith(`${place}/`);
