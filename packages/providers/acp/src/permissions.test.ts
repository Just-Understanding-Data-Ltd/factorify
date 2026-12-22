import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { temporaryFolder } from "@tx-agent-kit/provider-testing";
import { describe, expect, it } from "vitest";
import { optionFor, readWorkspaceOnly } from "./permissions";

describe("what an agent may do unasked", () => {
  it("is to think, and to read files that are really in its workspace", () => {
    const folder = temporaryFolder();
    const workspacePath = join(folder, "workspace");
    mkdirSync(workspacePath);
    writeFileSync(join(workspacePath, "notes.md"), "mine");
    writeFileSync(join(folder, "secret"), "not yours");
    symlinkSync(join(folder, "secret"), join(workspacePath, "link"));
    const may = (kind: string | undefined, ...paths: ReadonlyArray<string>) => readWorkspaceOnly({ kind, paths, workspacePath });
    expect(may("think")).toBe(true);
    expect(may("read", "notes.md")).toBe(true);
    expect(may("search", join(workspacePath, "notes.md"))).toBe(true);
    // Out of the workspace by name, through a link, alongside an allowed file, or unknown.
    for (const paths of [["../secret"], ["link"], ["notes.md", join(folder, "secret")], ["missing"], []]) expect(may("read", ...paths)).toBe(false);
    for (const kind of ["edit", "delete", "move", "execute", "fetch", "other", undefined]) expect(may(kind, "notes.md")).toBe(false);
  });

  it("is only ever allowed once", () => {
    const offer = (...kinds: ReadonlyArray<string>) => kinds.map((kind) => ({ optionId: kind, kind }));
    const all = offer("allow_always", "allow_once", "reject_always", "reject_once");
    expect(optionFor(true, all)).toBe("allow_once");
    expect(optionFor(false, all)).toBe("reject_once");
    expect(optionFor(true, offer("allow_always", "reject_once"))).toBeUndefined();
    expect(optionFor(false, offer("allow_once"))).toBeUndefined();
  });
});
