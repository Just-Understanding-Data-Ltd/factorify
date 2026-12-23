/**
 * What the workers of one machine tell each other of its GPU and its memory. They may work for different
 * control planes, so only the machine can bring them together: each keeps one small file in a folder of this
 * user, which says what its tasks take and which of them wait.
 *
 * Node has no lock that ends with its process. So a worker that wants to start something first writes that it
 * asks, and then reads what the others wrote: of two that ask at once, at least one sees the other. The one that
 * asked later steps back, and the other waits until it has. A file counts while its process lives and renews it.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { othersQueue, type WorkerQueue } from "@factorify/application/control-plane/worker";
import { Option, Schema } from "effect";

const RENEW_EVERY_MS = 10_000;
/** How many looks in a row, each as long after the last as a renewal takes, find a file unchanged before it no longer counts. */
const HANGS_AFTER = 4;
/** How long to wait for a turn. A worker takes about a millisecond for its own, so one that keeps it longer hangs. */
const PATIENCE_MS = 100;

/** A task that runs or waits, and since when. */
interface MachineTask {
  readonly queues: ReadonlyArray<WorkerQueue>;
  readonly sinceMs: number;
}
export interface MachineTasks {
  readonly running: ReadonlyArray<MachineTask>;
  readonly waiting: ReadonlyArray<MachineTask>;
}

/** The tasks of the machine's other workers. */
export interface OthersTasks extends MachineTasks {
  /** One of these workers has the turn to start something, or asks for it. */
  readonly isDeciding: boolean;
}

export interface MachineShare {
  readonly others: () => OthersTasks;
  /** Wait for the turn to start something: until the next `tell` no other worker starts anything. Undefined when one of them keeps it. */
  readonly takeTurn: () => OthersTasks | undefined;
  /** Say which tasks this worker has now, which ends its turn. */
  readonly tell: (own: MachineTasks) => void;
}

const NOBODY: OthersTasks = { running: [], waiting: [], isDeciding: false };
/** For a worker that has the machine to itself. */
export const ALONE: MachineShare = { others: () => NOBODY, takeTurn: () => NOBODY, tell: () => undefined };

const TasksSchema = Schema.Array(
  Schema.Struct({
    sinceMs: Schema.Number,
    queues: Schema.Array(
      Schema.Struct({ name: Schema.String, slots: Schema.Number, resource: Schema.Literals(["gpu", "general"]), memoryGb: Schema.optional(Schema.Number) }),
    ),
  }),
);
const FileSchema = Schema.Struct({
  renewedAtMs: Schema.Number,
  /** Since when its worker asks for the turn, or has it. */
  askedAtMs: Schema.optional(Schema.Number),
  running: TasksSchema,
  waiting: TasksSchema,
});
const decodeFile = Schema.decodeOption(Schema.fromJsonString(FileSchema));

/** What the others have to know of a task; nothing when it takes only of a provider. */
const toldOf = ({ queues, sinceMs }: MachineTask): typeof TasksSchema.Type => {
  const taken = queues.flatMap(({ name, slots, resource, memoryGb }) => (resource === "provider" ? [] : [{ name, slots, resource, memoryGb }]));
  return taken.length === 0 ? [] : [{ sinceMs, queues: taken }];
};
const heardOf = ({ queues, sinceMs }: (typeof TasksSchema.Type)[number]): MachineTask => ({ queues: queues.map(othersQueue), sinceMs });

type Environment = Readonly<Record<string, string | undefined>>;

/** A folder of this user's that outlives a restart of the machine. */
export const stateFolder = (name: string, { XDG_STATE_HOME: state = "" }: Environment = process.env): string =>
  join(isAbsolute(state) ? state : join(homedir(), ".local", "state"), "factorify", name);

/** The folder that all workers of this user on this machine share. */
export const machineFolder = (env: Environment = process.env): string =>
  env["FACTORIFY_MACHINE_DIR"] ? resolve(env["FACTORIFY_MACHINE_DIR"]) : stateFolder("machine", env);

/**
 * This process's environment, for a program it runs for a step. One that has the GPU already must not wait for it
 * again, and the folder is named because some agents are given another HOME.
 */
export const programEnvironment = (holdsGpu: boolean): Environment => ({
  ...process.env,
  FACTORIFY_MACHINE_DIR: machineFolder(),
  FACTORIFY_HOLDS_GPU: holdsGpu ? "1" : undefined,
});

/** Whether a process is there, or with a negative number anything of a process group. */
export const isAlive = (pid: number): boolean => {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    // Whatever may not be asked is there.
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

const readIfThere = (path: string): string => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
};

const napCell = new Int32Array(new SharedArrayBuffer(4));
const nap = () => void Atomics.wait(napCell, 0, 0, 1);

export const openMachineShare = ({
  folder = machineFolder(),
  renewEveryMs = RENEW_EVERY_MS,
  onTrouble = () => undefined,
}: {
  readonly folder?: string;
  readonly renewEveryMs?: number;
  /** Told once when the folder cannot be used. The worker then goes on as if it were alone, until it can. */
  readonly onTrouble?: (message: string) => void;
} = {}): MachineShare => {
  // Not the worker's id: two control planes may each have given a worker of this machine the same one.
  const own = `${process.pid}-${randomUUID().slice(0, 8)}.json`;
  const path = join(folder, own);
  let told: Pick<typeof FileSchema.Type, "running" | "waiting"> = { running: [], waiting: [] };
  const hasTasks = () => told.running.length + told.waiting.length > 0;
  /** The tasks as the file has them; undefined when it could not be written. */
  let written: string | undefined = JSON.stringify(told);
  let askedAtMs: number | undefined;
  let hasTrouble = false;

  const attempt = <A>(work: () => A, otherwise: A): A => {
    try {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      return work();
    } catch (error) {
      if (!hasTrouble) onTrouble(`${folder}, where this machine's workers share the GPU, cannot be used (${String(error)}): this one counts only its own tasks`);
      hasTrouble = true;
      return otherwise;
    }
  };

  const write = () => {
    if (askedAtMs === undefined && !hasTasks()) return rmSync(path, { force: true });
    writeFileSync(`${path}.new`, JSON.stringify({ renewedAtMs: Date.now(), askedAtMs, ...told }), { mode: 0o600 });
    // Replaced at once, so nobody reads half a file.
    renameSync(`${path}.new`, path);
  };

  /** When each other file was last renewed, how many looks in a row found it so, and when the last of these was. */
  let seen: ReadonlyMap<string, { readonly renewedAtMs: number; readonly times: number; readonly atMs: number }> = new Map();
  // By looks and not by the clock: after the machine has slept, every file is old.
  const seenAgain = (name: string, renewedAtMs: number) => {
    const atMs = performance.now();
    const before = seen.get(name);
    if (before?.renewedAtMs !== renewedAtMs) return { renewedAtMs, times: 0, atMs };
    return atMs - before.atMs < renewEveryMs ? before : { renewedAtMs, times: before.times + 1, atMs };
  };

  const othersFiles = () => {
    const files = readdirSync(folder).flatMap((name) => {
      const [, pid, isUnfinished] = /^(\d+)-\w+\.json(\.new)?$/.exec(name) ?? [];
      if (pid === undefined || name === own) return [];
      const file = Option.getOrUndefined(decodeFile(isUnfinished ? "" : readIfThere(join(folder, name))));
      const sight = file && seenAgain(name, file.renewedAtMs);
      if (!isAlive(Number(pid)) || (sight?.times ?? 0) >= HANGS_AFTER) {
        rmSync(join(folder, name), { force: true });
        return [];
      }
      return file && sight ? [{ name, sight, ...file }] : [];
    });
    seen = new Map(files.map(({ name, sight }) => [name, sight]));
    return files;
  };
  const tasksOf = (files: ReturnType<typeof othersFiles>): OthersTasks => ({
    running: files.flatMap(({ running }) => running.map(heardOf)),
    waiting: files.flatMap(({ waiting }) => waiting.map(heardOf)),
    isDeciding: files.some(({ askedAtMs }) => askedAtMs !== undefined),
  });

  let renewing: ReturnType<typeof setInterval> | undefined;
  /** Only a worker with a task has a file to renew. */
  const keepRenewing = () => {
    if (hasTasks() === (renewing !== undefined)) return;
    clearInterval(renewing);
    renewing = hasTasks() ? setInterval(() => attempt(write, undefined), renewEveryMs).unref() : undefined;
  };

  return {
    others: () => attempt(() => tasksOf(othersFiles()), NOBODY),
    takeTurn: () =>
      attempt(() => {
        const untilMs = performance.now() + PATIENCE_MS;
        for (;;) {
          const files = othersFiles();
          const asking = files.flatMap(({ name, askedAtMs }) => (askedAtMs === undefined ? [] : [{ name, askedAtMs }]));
          if (asking.length === 0) {
            if (askedAtMs !== undefined) return tasksOf(files);
            askedAtMs = Date.now();
            write();
            continue;
          }
          const mine = askedAtMs;
          if (mine !== undefined && asking.some((other) => other.askedAtMs < mine || (other.askedAtMs === mine && other.name < own))) {
            askedAtMs = undefined;
            write();
          }
          if (performance.now() > untilMs) return undefined;
          nap();
        }
      }, NOBODY),
    tell: ({ running, waiting }) => {
      const next = { running: running.flatMap(toldOf), waiting: waiting.flatMap(toldOf) };
      const text = JSON.stringify(next);
      if (text === written && askedAtMs === undefined) return;
      told = next;
      askedAtMs = undefined;
      written = attempt(() => {
        write();
        return text;
      }, undefined);
      keepRenewing();
    },
  };
};
