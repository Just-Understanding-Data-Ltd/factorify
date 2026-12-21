import { describe, expect, it } from "vitest";
import { cosineSimilarity, findSimilarOutputs } from "./enrichment";

describe("Generic Enrichment Primitive & Multimodal Cosine Dedupe", () => {
  it("computes accurate cosine similarity and filters semantic/visual near-duplicates", () => {
    expect(cosineSimilarity([1, 0, 0], [1, 0, 0])).toBe(1);
    expect(cosineSimilarity([1, 0, 0], [0, 1, 0])).toBe(0);

    const matches = findSimilarOutputs({
      queryVector: [0.9, 0.1, 0.0],
      candidates: [
        { runId: "r-self", enricherId: "clip-v1", vector: [0.9, 0.1, 0.0] },
        { runId: "r-near", enricherId: "clip-v1", vector: [0.88, 0.12, 0.0] },
        { runId: "r-diff", enricherId: "clip-v1", vector: [0.0, 0.1, 0.99] },
      ],
      threshold: 0.9,
      excludeRunId: "r-self",
    });
    expect(matches.length).toBe(1);
    expect(matches[0]?.runId).toBe("r-near");
    expect(matches[0]?.similarity).toBeGreaterThan(0.99);
  });

  it("never matches vectors of a different dimension", () => {
    expect(
      findSimilarOutputs({
        queryVector: [1, 0, 0],
        candidates: [{ runId: "r1", enricherId: "e1", vector: [1, 0] }],
        threshold: 0,
      }),
    ).toEqual([]);
  });
});
