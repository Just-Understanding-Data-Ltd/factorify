import { describe, expect, it } from "vitest";
import { mimeTypeOf, textFileOf } from "./file-types";

describe("the type of a file", () => {
  it.each([
    ["cut.mp4", "video/mp4"],
    ["photo.JPEG", "image/jpeg"],
    ["report.v2.pdf", "application/pdf"],
    ["sums.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
    ["runs/r1/part.glb", "model/gltf-binary"],
  ])("is what its name says: %s", (name, type) => {
    expect(mimeTypeOf(name)).toBe(type);
  });

  it.each(["notes", "archive.xyz", "old.md/notes"])("is not guessed when the name does not say: %s", (name) => {
    expect(mimeTypeOf(name)).toBe("application/octet-stream");
  });
});

describe("the file that a workflow's text is kept in", () => {
  it.each([
    ["text/csv", "csv"],
    ["text/html", "html"],
    ["application/json", "json"],
    ["application/ld+json", "json"],
    ["image/svg+xml", "svg"],
    ["text/x-own", "txt"],
  ])("is what the factory makes, when that is written as text: %s", (outputType, ending) => {
    expect(textFileOf(outputType)).toEqual({ mimeType: outputType, ending });
  });

  it.each(["text/markdown", "video/mp4", "application/pdf", "image/carousel"])("is Markdown otherwise: %s", (outputType) => {
    expect(textFileOf(outputType)).toEqual({ mimeType: "text/markdown", ending: "md" });
  });
});
