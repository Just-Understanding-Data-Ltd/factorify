import { describe, expect, it } from "vitest";
import { olderRunData } from "../testing/fixtures";
import { resolvePrimaryMedia } from "./media";
import type { ArtifactRow, RunEnrichmentRow } from "./types";

const folder = "r2://media/runs/run_1/attempt-1/";

/** The label a worker sends for each file it publishes. */
const label = (filename: string, mediaKind: "image" | "video", sizeBytes: number, minute: number): RunEnrichmentRow => ({
  id: `enr_${filename}`,
  run_id: "run_1",
  factory_id: "posts",
  enricher_id: "core-media-probe",
  schema_version: "1.0.0",
  artifact_sha256: `sha-${filename}`,
  transcript_text: null,
  tags_json: "[]",
  items_json: JSON.stringify([{ index: 0, filename, mediaKind, mimeType: mediaKind === "image" ? "image/png" : "video/mp4", sizeBytes }]),
  features_json: "{}",
  embedding_model: null,
  created_at: `2026-12-21T07:0${minute}:00Z`,
  updated_at: `2026-12-21T07:0${minute}:00Z`,
});

const file = (filename: string, mimeType: string, retentionClass = "final"): ArtifactRow => ({
  id: `art_${filename}`,
  run_id: "run_1",
  filename,
  mime_type: mimeType,
  backend: "cloudflare-r2",
  storage_key: filename,
  uri: `${folder}${filename}`,
  sha256: `sha-${filename}`,
  bytes: 1,
  retention_class: retentionClass,
  created_at: "2026-12-21T07:00:00Z",
});

const finishedWith = (filename: string) => olderRunData({ final_artifact_uri: `${folder}${filename}`, final_artifact_sha256: `sha-${filename}` }).run;

describe("the media of a run", () => {
  // The control plane lists the newest first.
  const slides = [label("slide-3.png", "image", 300, 3), label("slide-2.png", "image", 200, 2), label("slide-1.png", "image", 100, 1)];

  it("is a carousel when the run made several pictures, in the order they were made", () => {
    const media = resolvePrimaryMedia(finishedWith("post.json"), [file("post.json", "application/json"), file("slide-3.png", "image/png")], slides);
    expect(media.kind).toBe("carousel");
    expect(media.slides.map((slide) => [slide.filename, slide.sizeBytes])).toEqual([["slide-1.png", 100], ["slide-2.png", 200], ["slide-3.png", 300]]);
    expect(media.url).toBe("/v1/artifacts/run_1/slide-1.png");
  });

  it("is the final file with its own size, whatever was published after it", () => {
    const media = resolvePrimaryMedia(
      finishedWith("film.mp4"),
      [file("cover.png", "image/png"), file("film.mp4", "video/mp4")],
      [label("cover.png", "image", 40, 3), label("film.mp4", "video", 9000, 2), ...slides],
    );
    expect(media).toMatchObject({ kind: "video", url: "/v1/artifacts/run_1/film.mp4", probeSummary: { filename: "film.mp4", sizeBytes: 9000 } });
    const picture = resolvePrimaryMedia(finishedWith("slide-2.png"), [file("slide-3.png", "image/png"), file("slide-2.png", "image/png")], slides);
    expect(picture).toMatchObject({ kind: "image", url: "/v1/artifacts/run_1/slide-2.png", probeSummary: { sizeBytes: 200 } });
  });

  it("has no size when the final file has no label", () => {
    const media = resolvePrimaryMedia(finishedWith("film.mp4"), [file("film.mp4", "video/mp4")], slides);
    expect(media).toMatchObject({ kind: "video", probeSummary: null });
  });

  it("is the newest film while the run waits for a review, and never what a person attached", () => {
    const { run } = olderRunData({ status: "waiting-human-review" });
    expect(resolvePrimaryMedia(run, [], [label("film.mp4", "video", 9000, 4), ...slides])).toMatchObject({ kind: "video", url: "/v1/artifacts/run_1/film.mp4" });
    expect(resolvePrimaryMedia(run, [file("sketch.png", "image/png", "attachment")], [])).toMatchObject({ kind: "none", url: null });
    expect(resolvePrimaryMedia(run, [file("film.mp4", "video/mp4")], [])).toMatchObject({ kind: "video", url: "/v1/artifacts/run_1/film.mp4" });
  });
});
