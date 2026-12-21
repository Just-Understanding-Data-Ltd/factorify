import type { Effect } from "effect";

export interface TranscriptionResult {
  readonly text: string;
  readonly language?: string;
  readonly durationSec?: number;
  readonly modelId: string;
}

export interface EmbeddingResult {
  readonly modelId: string;
  readonly vector: ReadonlyArray<number>;
}

/**
 * Generic EnrichmentPort sitting over effect/ai (TranscriptionModel, EmbeddingModel, LanguageModel).
 * Domain-specific feature JSON schemas & prompts live strictly inside vertical plugins.
 */
export interface EnrichmentPort<E = never> {
  readonly transcribe?: (artifactUri: string) => Effect.Effect<TranscriptionResult, E>;
  readonly embed?: (input: { readonly text?: string; readonly artifactUri?: string }) => Effect.Effect<EmbeddingResult, E>;
  readonly extractFeatures?: (input: {
    readonly artifactUri: string;
    readonly transcriptText?: string;
    readonly schemaName: string;
    readonly jsonSchema: object;
  }) => Effect.Effect<{ readonly featuresJson: string; readonly tags: ReadonlyArray<string> }, E>;
}

export interface SimilarityCandidate {
  readonly runId: string;
  readonly enricherId: string;
  readonly vector: ReadonlyArray<number>;
}

export interface SimilarityMatch {
  readonly runId: string;
  readonly enricherId: string;
  readonly similarity: number;
}

export const cosineSimilarity = (a: ReadonlyArray<number>, b: ReadonlyArray<number>): number => {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? 0;
    if (!Number.isFinite(va) || !Number.isFinite(vb)) return 0;
    dot += va * vb;
    magA += va * va;
    magB += vb * vb;
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  if (!Number.isFinite(denom) || denom === 0 || !Number.isFinite(dot)) return 0;
  return Math.round((dot / denom) * 10000) / 10000;
};

/** Find past runs whose multimodal embedding exceeds `threshold` (for semantic/visual dedupe). */
export const findSimilarOutputs = (params: {
  readonly queryVector: ReadonlyArray<number>;
  readonly candidates: ReadonlyArray<SimilarityCandidate>;
  readonly threshold?: number;
  readonly limit?: number;
  readonly excludeRunId?: string;
}): ReadonlyArray<SimilarityMatch> => {
  if (params.queryVector.length === 0 || !params.queryVector.every((v) => Number.isFinite(v))) {
    return [];
  }
  const rawThresh = params.threshold ?? 0.88;
  const threshold = Number.isFinite(rawThresh) ? Math.max(0, Math.min(1, rawThresh)) : 0.88;
  const limit = Math.max(1, Math.min(50, params.limit ?? 10));
  const matches: Array<SimilarityMatch> = [];
  for (const c of params.candidates) {
    if (params.excludeRunId && c.runId === params.excludeRunId) continue;
    if (c.vector.length !== params.queryVector.length) continue;
    let normSq = 0;
    let valid = true;
    for (const v of c.vector) {
      if (!Number.isFinite(v)) {
        valid = false;
        break;
      }
      normSq += v * v;
    }
    if (!valid || normSq === 0 || !Number.isFinite(normSq)) continue;
    const similarity = cosineSimilarity(params.queryVector, c.vector);
    if (similarity >= threshold) {
      matches.push({ runId: c.runId, enricherId: c.enricherId, similarity });
    }
  }
  return matches.sort((a, b) => b.similarity - a.similarity).slice(0, limit);
};
