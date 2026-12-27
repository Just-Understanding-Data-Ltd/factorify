import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { fakeR2Config, openFakeR2, tempDir } from "@factorify/testing/testing";
import { Effect } from "effect";
import { vi } from "vitest";
import { storeFolder } from "./store-folder";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** A folder with files in it, one of them deeper, and a bucket to keep it in. */
const aFolder = Effect.gen(function* () {
  const r2 = yield* Effect.promise(() => openFakeR2());
  vi.stubGlobal("fetch", r2.fetch);
  const root = tempDir();
  const folder = join(root, "renders");
  mkdirSync(join(folder, "frames"), { recursive: true });
  writeFileSync(join(folder, "film.mp4"), "a film");
  writeFileSync(join(folder, "frames", "one.png"), "a picture");
  const stepFolder = join(root, "run", "stages");
  mkdirSync(stepFolder, { recursive: true });
  return { r2, folder, bucket: { r2: fakeR2Config, stepFolder } };
});

describe("keeping a folder in the bucket", () => {
  // @spec INV-WF-180
  it.effect("sends each file under the folder's name, with a list of them, and leaves the folder where it is", () => Effect.gen(function* () {
    const { r2, folder, bucket } = yield* aFolder;
    symlinkSync("film.mp4", join(folder, "latest.mp4"));
    const stored = yield* storeFolder(bucket, { folder, as: "renders/2026-10" });
    expect(stored).toEqual({ uri: "r2://media/folders/renders/2026-10/", manifest: "r2://media/folders/renders/2026-10.manifest.json", files: 2, bytes: 15, removed: false });
    expect(r2.objects.get("folders/renders/2026-10/film.mp4")?.toString()).toBe("a film");
    expect(r2.objects.get("folders/renders/2026-10/frames/one.png")?.toString()).toBe("a picture");
    expect(r2.objects.get("folders/renders/2026-10.manifest.json")?.toString()).toBe(
      JSON.stringify({
        files: [
          { path: "film.mp4", bytes: 6, sha256: sha256("a film") },
          { path: "frames/one.png", bytes: 9, sha256: sha256("a picture") },
        ],
        links: [{ path: "latest.mp4", to: "film.mp4" }],
      }),
    );
    expect(existsSync(join(folder, "film.mp4"))).toBe(true);
  }));

  // @spec INV-WF-181
  it.effect("removes the folder once each file came back from the bucket with the bytes of the disk", () => Effect.gen(function* () {
    const { r2, folder, bucket } = yield* aFolder;
    const stored = yield* storeFolder(bucket, { folder, as: "renders", thenRemove: true });
    expect(stored.removed).toBe(true);
    expect(existsSync(folder)).toBe(false);
    // Each file was read back whole, after it was sent.
    expect(r2.requests.filter((request) => request.startsWith("GET folders/renders/")).sort()).toEqual(["GET folders/renders/film.mp4", "GET folders/renders/frames/one.png"]);
  }));

  // @spec INV-WF-181
  it.effect("keeps the folder when the bucket gives other bytes back", () => Effect.gen(function* () {
    const { r2, folder, bucket } = yield* aFolder;
    r2.behaviour.corrupt = (bytes) => Buffer.from(bytes.toString().toUpperCase());
    const failure = yield* Effect.flip(storeFolder(bucket, { folder, as: "renders", thenRemove: true }));
    expect(failure.signature).toBe("folder_not_kept");
    expect(existsSync(join(folder, "film.mp4"))).toBe(true);
    expect(r2.objects.has("folders/renders.manifest.json")).toBe(false);
  }));

  // @spec INV-WF-181
  it.effect("keeps the folder when a file changed while the others were sent", () => Effect.gen(function* () {
    const { r2, folder, bucket } = yield* aFolder;
    r2.behaviour.onStored = (key) => {
      if (key.endsWith("one.png")) writeFileSync(join(folder, "film.mp4"), "another film, and longer");
    };
    const failure = yield* Effect.flip(storeFolder(bucket, { folder, as: "renders", thenRemove: true }));
    expect(["folder_changed", "folder_not_sent"]).toContain(failure.signature);
    expect(existsSync(join(folder, "film.mp4"))).toBe(true);
  }));

  // @spec INV-WF-180
  it.effect("does not send again what an earlier try got there, but reads it back all the same", () => Effect.gen(function* () {
    const { r2, folder, bucket } = yield* aFolder;
    r2.behaviour.refuse = (method, key) => (method === "PUT" && key.endsWith("one.png") ? 500 : undefined);
    expect((yield* Effect.flip(storeFolder(bucket, { folder, as: "renders", thenRemove: true }))).retryable).toBe(true);
    expect(existsSync(folder)).toBe(true);

    r2.behaviour.refuse = undefined;
    r2.requests.length = 0;
    expect((yield* storeFolder(bucket, { folder, as: "renders", thenRemove: true })).removed).toBe(true);
    expect(r2.uploads()).toEqual(["folders/renders/frames/one.png", "folders/renders.manifest.json"]);
    expect(r2.requests).toContain("GET folders/renders/film.mp4");
  }));

  // @spec INV-WF-182
  it.effect("sends nothing of a folder with a file too large for one upload, or with what a bucket cannot keep", () => Effect.gen(function* () {
    const { r2, folder, bucket } = yield* aFolder;
    expect((yield* Effect.flip(storeFolder({ ...bucket, mostBytes: 8 }, { folder, as: "renders", thenRemove: true }))).signature).toBe("file_too_large");
    execFileSync("mkfifo", [join(folder, "pipe")]);
    expect((yield* Effect.flip(storeFolder(bucket, { folder, as: "renders", thenRemove: true }))).signature).toBe("folder_not_storable");
    expect(r2.uploads()).toEqual([]);
    expect(existsSync(join(folder, "film.mp4"))).toBe(true);
  }));

  // @spec INV-WF-182
  it.effect("refuses a name that would leave its place in the bucket, a path that is not absolute, and the folder the step works in", () => Effect.gen(function* () {
    const { r2, folder, bucket } = yield* aFolder;
    expect((yield* Effect.flip(storeFolder(bucket, { folder, as: "../runs" }))).signature).toBe("folder_name");
    expect((yield* Effect.flip(storeFolder(bucket, { folder, as: "a//b" }))).signature).toBe("folder_name");
    expect((yield* Effect.flip(storeFolder(bucket, { folder: "renders", as: "renders" }))).signature).toBe("folder_missing");
    expect((yield* Effect.flip(storeFolder(bucket, { folder: join(folder, "none"), as: "renders" }))).signature).toBe("folder_missing");
    expect((yield* Effect.flip(storeFolder(bucket, { folder: join(bucket.stepFolder, ".."), as: "run", thenRemove: true }))).signature).toBe("folder_in_use");
    expect((yield* Effect.flip(storeFolder({ ...bucket, r2: undefined }, { folder, as: "renders" }))).signature).toBe("no_bucket");
    expect(r2.uploads()).toEqual([]);
  }));
});
