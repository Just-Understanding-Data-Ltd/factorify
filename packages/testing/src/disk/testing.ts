/** Stand-ins for `vi.mock("node:fs")` and `vi.mock("node:fs/promises")` that do the work, and note what is written through to the disk and what gets its name. */
import type * as Fs from "node:fs";
import type * as FsPromises from "node:fs/promises";
import { basename, dirname } from "node:path";

/** What was asked of the disk, in order. */
export type DiskWork = Array<{ readonly wroteThrough: string } | { readonly named: string; readonly from: string }>;

export const notedFs = (real: typeof Fs, did: DiskWork) => {
  const opened = new Map<number, string>();
  return {
    ...real,
    openSync: (...args: Parameters<typeof real.openSync>) => {
      const file = real.openSync(...args);
      opened.set(file, String(args[0]));
      return file;
    },
    fsyncSync: (file: number) => {
      real.fsyncSync(file);
      did.push({ wroteThrough: opened.get(file) ?? "?" });
    },
    renameSync: (from: string, to: string) => {
      real.renameSync(from, to);
      did.push({ named: to, from });
    },
  };
};

export const notedFsPromises = (real: typeof FsPromises, did: DiskWork) => ({
  ...real,
  open: async (...args: Parameters<typeof real.open>) => {
    const file = await real.open(...args);
    const sync = file.sync.bind(file);
    file.sync = () => sync().then(() => void did.push({ wroteThrough: String(args[0]) }));
    return file;
  },
  rename: async (from: string, to: string) => {
    await real.rename(from, to);
    did.push({ named: to, from });
  },
});

/** The files that got their name in a folder, and whether each would outlive a power cut: it was written through before it had its name, and its name right after. */
export const keptIn = (did: DiskWork, folder: string) =>
  did.flatMap((work, index) => {
    if (!("named" in work) || !work.named.includes(folder)) return [];
    const wrote = (path: string, within: DiskWork) => within.some((each) => "wroteThrough" in each && each.wroteThrough === path);
    return [{ name: basename(work.named), isSafe: wrote(work.from, did.slice(0, index)) && wrote(dirname(work.named), did.slice(index + 1, index + 2)) }];
  });
