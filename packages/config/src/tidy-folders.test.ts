/** The [[tidy_folders]] of config.toml: what a rule may say, and where on a machine it may point. */
import { describe, expect, it } from "vitest";
import { defaultFactorifyConfig, placeTidyFolder, readFactorifyConfigToml, renderDocumentedConfigToml, type TidyFolder, tidyFolderFaults } from "./index";

const rule = (over: Partial<TidyFolder> = {}): TidyFolder => ({ path: "~/data/downloads", olderThanHours: 24, how: "remove", as: "downloads", prefix: "", depth: 1, ...over });

/** What config.toml gives for these lines under one [[tidy_folders]], and what it says of them. */
const read = (...lines: ReadonlyArray<string>) => {
  const { config, warnings } = readFactorifyConfigToml(["[[tidy_folders]]", ...lines].join("\n"));
  return { folders: config.tidyFolders, warnings: warnings.map(({ line, message }) => `${line}: ${message}`) };
};

describe("a [[tidy_folders]] block of config.toml", () => {
  it("names no folder to tidy until one is written", () => {
    expect(defaultFactorifyConfig.tidyFolders).toEqual([]);
    expect(readFactorifyConfigToml(renderDocumentedConfigToml()).config.tidyFolders).toEqual([]);
  });

  it("removes what is directly in the folder and is not hidden, unless it says otherwise", () => {
    expect(read('path = "~/data/downloads"', "older_than_hours = 24")).toEqual({ folders: [rule()], warnings: [] });
  });

  it("takes an age in days, a way to archive, a name in the bucket, a prefix and a depth", () => {
    const { folders, warnings } = read('path = "/srv/renders/out"', "older_than_days = 30", 'how = "archive"', 'as = "renders/2026"', 'prefix = ".partial-"', "depth = 2");
    expect(warnings).toEqual([]);
    expect(folders).toEqual([{ path: "/srv/renders/out", olderThanHours: 720, how: "archive", as: "renders/2026", prefix: ".partial-", depth: 2 }]);
  });

  it("keeps a folder in the bucket under the last part of its path, when it does not say", () => {
    expect(read('path = "/srv/renders/out"', "older_than_days = 30", 'how = "archive"').folders[0]?.as).toBe("out");
  });

  it("comes back as it was written, from the file that the control plane writes", () => {
    const tidyFolders = [
      rule(),
      rule({ path: "~/data/cache", olderThanHours: 36, prefix: ".partial-", depth: 2, as: "cache" }),
      rule({ path: "/srv/renders/out", olderThanHours: 720, how: "archive", as: "renders/2026" }),
      rule({ path: "/srv/renders/old", olderThanHours: 48, how: "archive", as: "old" }),
    ];
    const toml = renderDocumentedConfigToml({ ...defaultFactorifyConfig, tidyFolders });
    expect(toml).toContain('[[tidy_folders]]\npath = "~/data/cache"\nolder_than_hours = 36\nhow = "remove"\nprefix = ".partial-"\ndepth = 2');
    expect(toml).toContain('[[tidy_folders]]\npath = "/srv/renders/out"\nolder_than_days = 30\nhow = "archive"\nas = "renders/2026"');
    expect(readFactorifyConfigToml(toml)).toMatchObject({ config: { tidyFolders }, warnings: [] });
  });

  // @spec INV-WF-186
  it.each([
    ["a path that is not written from the root or from home", ['path = "data/downloads"', "older_than_days = 1"], "2: tidy_folders.path cannot be"],
    ["a path with .. in it", ['path = "~/data/../.."', "older_than_days = 1"], "2: tidy_folders.path cannot be"],
    ["the root of the disk", ['path = "/"', "older_than_days = 1"], "2: tidy_folders.path cannot be"],
    ["a folder beside the homes", ['path = "/srv/data"', "older_than_days = 1"], "2: tidy_folders.path cannot be"],
    ["the home folder itself", ['path = "~/"', "older_than_days = 1"], "2: tidy_folders.path cannot be"],
    ["no age", ['path = "~/data/downloads"'], "1: This [[tidy_folders]] does nothing: older_than_days or older_than_hours is needed"],
    ["an age of nought", ['path = "~/data/downloads"', "older_than_hours = 0"], "3: tidy_folders.older_than_hours must be a number above 0, not 0."],
    ["an age below nought", ['path = "~/data/downloads"', "older_than_days = -7"], "3: tidy_folders.older_than_days must be a number above 0, not -7."],
    ["an age in words", ['path = "~/data/downloads"', 'older_than_days = "a week"'], '3: tidy_folders.older_than_days must be a number above 0, not "a week".'],
    ["two ages", ['path = "~/data/downloads"', "older_than_days = 1", "older_than_hours = 12"], "4: tidy_folders.older_than_hours is set beside older_than_days"],
    ["a way that is misspelt", ['path = "~/data/downloads"', "older_than_days = 1", 'how = "archve"'], '4: tidy_folders.how must be "remove" or "archive", not "archve".'],
    ["a name that leaves the place of folders in the bucket", ['path = "~/data/renders"', "older_than_days = 1", 'how = "archive"', 'as = "../runs"'], "5: tidy_folders.as cannot be"],
    ["a last part that is no name in the bucket", ['path = "~/data/my renders"', "older_than_days = 1", 'how = "archive"'], "1: This [[tidy_folders]] does nothing: as cannot be"],
    ["a prefix of the dot alone", ['path = "~/data/downloads"', "older_than_days = 1", 'prefix = "."'], "4: tidy_folders.prefix cannot be"],
    ["a prefix that is a path", ['path = "~/data/downloads"', "older_than_days = 1", 'prefix = "a/b"'], "4: tidy_folders.prefix cannot be"],
    ["a depth beyond 3", ['path = "~/data/downloads"', "older_than_days = 1", "depth = 4"], "4: tidy_folders.depth must be a whole number from 1 to 3, not 4."],
    ["a depth that is no whole number", ['path = "~/data/downloads"', "older_than_days = 1", "depth = 1.5"], "4: tidy_folders.depth must be a whole number from 1 to 3, not 1.5."],
  ])("does nothing with %s, and its line says so", (_, lines, said) => {
    const { folders, warnings } = read(...lines);
    expect(folders).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(said);
    expect(warnings[0]).toContain("This [[tidy_folders]] does nothing");
  });

  // @spec INV-WF-186
  it("is left out whole when one of its settings is wrong, and the blocks beside it count", () => {
    const { config, warnings } = readFactorifyConfigToml(
      ['[[tidy_folders]]', 'path = "~/data/downloads"', "older_than_days = -1", 'how = "archive"', "", "[[tidy_folders]]", 'path = "~/data/work"', "older_than_days = 7", "", "[[tidy_folders]]", "older_than_days = 7"].join("\n"),
    );
    expect(config.tidyFolders).toEqual([rule({ path: "~/data/work", olderThanHours: 168, as: "work" })]);
    expect(warnings.map(({ line, setting }) => [line, setting])).toEqual([
      [3, "tidy_folders.older_than_days"],
      [10, "tidy_folders"],
    ]);
  });

  it("says of a name in the bucket that nothing reads it where things are only removed", () => {
    const { folders, warnings } = read('path = "~/data/downloads"', "older_than_days = 1", 'as = "downloads/old"');
    expect(folders).toHaveLength(1);
    expect(warnings).toEqual(['4: tidy_folders.as does nothing unless how = "archive".']);
  });
});

describe("a rule for a folder to tidy", () => {
  it("has nothing wrong with it as config.toml gives it", () => {
    expect(tidyFolderFaults(rule())).toEqual([]);
    expect(tidyFolderFaults(rule({ how: "archive", as: "renders/2026", prefix: ".partial-", depth: 3 }))).toEqual([]);
  });

  // @spec INV-WF-186
  it("is refused again by whoever is given it, setting by setting", () => {
    const faults = tidyFolderFaults({ path: "data", olderThanHours: 0, how: "archive", as: "..", prefix: "a/b", depth: 9 });
    expect(faults.map(({ setting }) => setting)).toEqual(["path", "older_than_hours", "as", "prefix", "depth"]);
  });
});

describe("where a rule leads on a machine", () => {
  const place = { home: "/home/user", apart: ["/var/tmp/work/runs", "/home/user/.local/state/factorify"] };
  const faults = (path: string, where = place) => placeTidyFolder(path, where).faults;

  it("is from the home folder of that machine when it is written with ~/", () => {
    expect(placeTidyFolder("~/data/downloads", place)).toEqual({ path: "/home/user/data/downloads", faults: [] });
    expect(placeTidyFolder("/srv/data//renders/", place)).toEqual({ path: "/srv/data/renders", faults: [] });
  });

  // @spec INV-WF-187
  it.each(["/", "/home", "/home/user", "/home/user/"])("is nowhere to tidy at %s, which is the home folder or holds it", (path) => {
    expect(faults(path)).toContainEqual(expect.stringContaining("is the home folder or holds it"));
  });

  // @spec INV-WF-187
  it("is nowhere to tidy fewer than three folders deep, also from a home that is itself near the root", () => {
    expect(faults("/srv/data")).toEqual([expect.stringContaining("too near it")]);
    expect(faults("~/downloads", { home: "/root", apart: [] })).toEqual([expect.stringContaining('"/root/downloads" is the root of the disk or too near it')]);
    expect(faults("~/data/downloads", { home: "/root", apart: [] })).toEqual([]);
  });

  // @spec INV-WF-187
  it.each(["/var/tmp/work/runs", "/var/tmp/work/runs/abc", "/var/tmp/work", "~/.local/state/factorify/machine", "~/.local/state", "~/.local"])("is nowhere to tidy at %s, which lies in what has rules of its own or holds it", (path) => {
    expect(faults(path)).toEqual([expect.stringContaining("looked after by rules of its own")]);
  });

  it("takes a folder for another one when only the beginning of its name is the same", () => {
    expect(faults("/var/tmp/work/runs-of-mine")).toEqual([]);
    expect(faults("/home/user-two/data")).toEqual([]);
  });
});
