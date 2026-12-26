/** How the open files of a machine are read, from what lsof prints and from a folder laid out as /proc. */
import { mkdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { tempDir } from "@factorify/testing/testing";
import { isOpenIn, procInventory, readLsof } from "./open-files";

describe("the open files of a machine", () => {
  // @spec INV-CLEAN-009
  it("are read from what lsof prints, by path and by device and inode, and trusted only when the worker is among them", () => {
    const output = ["p100", "fcwd", "D0x1000010", "i42", "n/work/runs/run_a", "\nf3", "D0x1000010", "i18446744073709551615", "n/work/runs/run_b/log.txt (deleted)", "\np200", "frtd", "n/", ""].join("\0");
    const read = readLsof(output, 100);
    expect(read).toEqual({ open: { paths: ["/", "/work/runs/run_a", "/work/runs/run_b/log.txt"], ids: new Set(["16777232:42", "16777232:18446744073709551615"]) } });
    const withoutWorker = readLsof(output, 300);
    expect("problem" in withoutWorker ? withoutWorker.problem : "").toContain("300");
    if (!("open" in read)) return;
    expect(["/work/runs/run_a", "/work/runs/run_b", "/work/runs", "/work/runs/run_ab", "/work/runs/run"].map((place) => isOpenIn(read.open, place))).toEqual([true, true, true, false, false]);
    // What every process has as its root does not make every place open.
    expect(isOpenIn(read.open, "/work")).toBe(true);
    expect(isOpenIn({ paths: ["/"], ids: new Set() }, "/work")).toBe(false);
  });

  // @spec INV-CLEAN-009
  it("are read from the links of each process under /proc, and not trusted when the worker's cannot be read", () => {
    const proc = tempDir();
    const work = tempDir();
    writeFileSync(join(work, "open.txt"), "x");
    for (const [pid, cwd, fd] of [["7", work, join(work, "open.txt")], ["8", "/", "/dev/null"]] as const) {
      mkdirSync(join(proc, pid, "fd"), { recursive: true });
      symlinkSync(cwd, join(proc, pid, "cwd"));
      symlinkSync(fd, join(proc, pid, "fd", "3"));
      writeFileSync(join(proc, pid, "maps"), `7f00-7f01 r-xp 00000000 08:01 1234 ${join(work, "lib.so")}\n7f02-7f03 rw-p 00000000 00:00 0\n`);
    }
    const read = procInventory(7, proc);
    expect(read).toHaveProperty("open");
    if (!("open" in read)) return;
    expect(read.open.paths).toEqual(expect.arrayContaining([work, join(work, "open.txt"), join(work, "lib.so")]));
    const { dev, ino } = statSync(join(work, "open.txt"), { bigint: true });
    expect(read.open.ids.has(`${dev}:${ino}`)).toBe(true);
    expect(isOpenIn(read.open, work)).toBe(true);
    const unreadable = procInventory(9, proc);
    expect("problem" in unreadable ? unreadable.problem : "").toContain("9");
  });
});
