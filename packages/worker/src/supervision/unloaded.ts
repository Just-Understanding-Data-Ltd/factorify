/**
 * What supervisors changed in the code and have not loaded since. A note beside the code says of each file what it held
 * before and what they left in it. So a worker that is started again knows of it, and can put the files back when the
 * code does not load: one supervisor that was cut off between two edits must not keep a whole vertical from its workers.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { uptime } from "node:os";
import { join, relative } from "node:path";
import { isAlive } from "@factorify/provider-core/guard";
import { Option, Schema } from "effect";

/** `before` is null for a file that was not there. */
const Left = Schema.Struct({ path: Schema.String, before: Schema.NullOr(Schema.String), after: Schema.String });
const Note = Schema.fromJsonString(Schema.Struct({ pid: Schema.Int, files: Schema.Array(Left) }));
const decodeNote = Schema.decodeOption(Note);
const encodeNote = Schema.encodeSync(Note);

const UNLOADED = "unloaded-";
const PUT_BACK = "put-back-";

/** Where supervisors keep what is theirs in the folder of the code. */
export const looksIn = (folder: string): string => join(folder, ".factorify", "looks");

/** Make a folder there, which the project's own version control does not see. */
export const makePlace = (folder: string, place = looksIn(folder)): void => {
  mkdirSync(place, { recursive: true });
  writeFileSync(join(looksIn(folder), ".gitignore"), "*\n");
};

const textOf = (path: string): string | null => (existsSync(path) ? readFileSync(path, "utf8") : null);
const filesOf = (note: string) => Option.match(decodeNote(textOf(note) ?? ""), { onNone: () => [], onSome: ({ files }) => files });
const write = (path: string, text: string | null): void => (text === null ? rmSync(path, { force: true }) : writeFileSync(path, text));

/** A name that is still free, so that nothing kept is written over, and a person hears other words than last time and so hears them. */
const keptAs = (putBack: string, count = 1): string => {
  const file = count === 1 ? `${putBack}.json` : `${putBack}.${count}.json`;
  return existsSync(file) ? keptAs(putBack, count + 1) : file;
};

/** What the supervisor of one factory has not loaded yet. */
export const unloadedIn = (folder: string, factoryId: string) => {
  const name = encodeURIComponent(factoryId);
  const [note, putBack] = [join(looksIn(folder), `${UNLOADED}${name}`), join(looksIn(folder), `${PUT_BACK}${name}`)];
  return {
    isAny: () => existsSync(note),
    /** Say that this file is about to hold `after`. */
    add: (file: string, after: string): void => {
      makePlace(folder);
      const [path, held, files] = [relative(folder, file), textOf(file), filesOf(note)];
      const known = files.find((each) => each.path === path);
      // Whatever somebody else did to it since is what is put back then.
      const before = known !== undefined && known.after === held ? known.before : held;
      writeFileSync(note, encodeNote({ pid: process.pid, files: [...files.filter((each) => each !== known), { path, before, after }] }));
    },
    clear: (): void => rmSync(note, { force: true }),
    /** The files that were put back when the worker started, and where what they held is kept once that `wasTold`. Undefined when there are none, or after that. */
    putBack: () => {
      if (!existsSync(putBack)) return undefined;
      const kept = keptAs(putBack);
      return { files: filesOf(putBack).map(({ path }) => path), kept, wasTold: (): void => renameSync(putBack, kept) };
    },
  };
};

/** Whether the process that wrote a note may still be at work on the code. After a restart of the machine another one may have its number. */
const isAtWork = (note: string): boolean =>
  // Another worker that starts at the same time may have taken the note.
  (statSync(note, { throwIfNoEntry: false })?.mtimeMs ?? 0) > Date.now() - uptime() * 1000 && Option.exists(decodeNote(textOf(note) ?? ""), ({ pid }) => pid !== process.pid && isAlive(pid));

/**
 * Put the files back that supervisors of this folder left changed and never loaded. A file that somebody else changed
 * since stays as it is. Undefined when there are none. Then either `keep` it so, or `undo` it when it does not help.
 */
export const putBackUnloaded = (folder: string) => {
  const looks = looksIn(folder);
  const names = existsSync(looks) ? readdirSync(looks).filter((name) => name.startsWith(UNLOADED) && !isAtWork(join(looks, name))) : [];
  let left = names.flatMap((name) => filesOf(join(looks, name)).map((file) => ({ ...file, name })));
  const done: Array<(typeof left)[number]> = [];
  // Two of them may have changed one file, one after the other, so each that was put back may make way for another.
  for (let before = -1; done.length > before; ) {
    before = done.length;
    left = left.filter((file) => {
      const place = join(folder, file.path);
      if (textOf(place) !== file.after) return true;
      write(place, file.before);
      done.push(file);
      return false;
    });
  }
  if (done.length === 0) return undefined;
  return {
    files: [...new Set(done.map(({ path }) => path))],
    keep: (): void => {
      for (const name of new Set(done.map((file) => file.name))) {
        try {
          renameSync(join(looks, name), join(looks, name.replace(UNLOADED, PUT_BACK)));
        } catch {
          // Another worker that started at the same time has done it.
        }
      }
    },
    undo: (): void => {
      for (const { path, after } of [...done].reverse()) write(join(folder, path), after);
    },
  };
};
