import { createHash } from "node:crypto";

export type OutputType =
  | "video/mp4"
  | "image/png"
  | "image/carousel"
  | "text/markdown"
  | "audio/mpeg"
  | "web/bundle"
  | "application/json";

export type StageKind =
  | "research"
  | "generate"
  | "code-agent"
  | "local-model"
  | "api-media"
  | "render"
  | "eval"
  | "human-review"
  | "publish";

export interface HumanReviewPolicy {
  readonly trigger: "always" | "on-eval-fail" | "sample";
  readonly samplePct?: number;
  readonly rubricIds: ReadonlyArray<string>;
  readonly rewindToOnRequestChanges?: string;
}

export interface StageDefinition {
  readonly id: string;
  readonly kind: StageKind;
  readonly dependsOn: ReadonlyArray<string>;
  readonly resourceQueue: string;
  readonly priority?: "high" | "normal" | "low";
  readonly timeoutSec: number;
  readonly maxAttempts: number;
  readonly rubricIds?: ReadonlyArray<string>;
  readonly rewindTo?: string;
  readonly maxRewinds?: number;
  readonly deterministicGates?: ReadonlyArray<string>;
}

export interface FactorySpec {
  readonly slug: string;
  readonly name: string;
  readonly version: string;
  readonly outputType: OutputType;
  readonly stages: ReadonlyArray<StageDefinition>;
  readonly defaultRubricIds: ReadonlyArray<string>;
}

export interface RunManifest {
  readonly runId: string;
  readonly factorySlug: string;
  readonly factoryVersion: string;
  readonly createdAt: string;
  readonly inputPayload: Record<string, string | number | boolean | null>;
  readonly inputSha256: string;
  readonly armId: string;
  readonly armVector: {
    readonly promptHashes: Record<string, string>;
    readonly codeModel: string;
    readonly criticModel: string;
    readonly lipsyncModel: string;
    readonly ttsVoice: string;
    readonly avatarId: string;
    readonly hookCategory: string;
    readonly templateFamily: string;
    readonly seed: number;
  };
  readonly banditDecision: {
    readonly policy: "thompson" | "ucb1" | "epsilon-greedy" | "fixed";
    readonly explored: boolean;
    readonly candidateArms: ReadonlyArray<string>;
  };
}

export interface DagValidationResult {
  readonly ok: boolean;
  readonly errors: ReadonlyArray<string>;
  readonly waves: ReadonlyArray<ReadonlyArray<StageDefinition>>;
}

export const sha256Hex = (input: string): string =>
  createHash("sha256").update(input).digest("hex");

export const validateAndPlanDag = (
  stages: ReadonlyArray<StageDefinition>,
): DagValidationResult => {
  const errors: Array<string> = [];
  const byId = new Map<string, StageDefinition>();
  for (const s of stages) {
    if (byId.has(s.id)) {
      errors.push(`Duplicate stage id: ${s.id}`);
    }
    byId.set(s.id, s);
  }
  for (const s of stages) {
    for (const dep of s.dependsOn) {
      if (!byId.has(dep)) {
        errors.push(`Stage "${s.id}" depends on unknown stage "${dep}"`);
      }
      if (dep === s.id) {
        errors.push(`Stage "${s.id}" cannot depend on itself`);
      }
    }
    if (s.rewindTo && !byId.has(s.rewindTo)) {
      errors.push(`Stage "${s.id}" rewinds to unknown stage "${s.rewindTo}"`);
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors, waves: [] };
  }

  const remaining = new Map(byId);
  const completed = new Set<string>();
  const waves: Array<ReadonlyArray<StageDefinition>> = [];

  while (remaining.size > 0) {
    const ready: Array<StageDefinition> = [];
    for (const s of remaining.values()) {
      if (s.dependsOn.every((d) => completed.has(d))) {
        ready.push(s);
      }
    }
    if (ready.length === 0) {
      return {
        ok: false,
        errors: [
          `Cycle detected involving stages: ${[...remaining.keys()].join(", ")}`,
        ],
        waves: [],
      };
    }
    waves.push(ready);
    for (const r of ready) {
      completed.add(r.id);
      remaining.delete(r.id);
    }
  }
  return { ok: true, errors: [], waves };
};

export const buildRunManifest = (params: {
  readonly runId: string;
  readonly factorySlug: string;
  readonly factoryVersion: string;
  readonly createdAt: string;
  readonly inputPayload: Record<string, string | number | boolean | null>;
  readonly armId: string;
  readonly armVector: RunManifest["armVector"];
  readonly banditDecision: RunManifest["banditDecision"];
}): RunManifest => {
  const sortedKeys = Object.keys(params.inputPayload).sort();
  const canonical: Record<string, string | number | boolean | null> = {};
  for (const k of sortedKeys) {
    canonical[k] = params.inputPayload[k] ?? null;
  }
  return {
    ...params,
    inputSha256: sha256Hex(JSON.stringify(canonical)),
  };
};

export type RunConfigValue =
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<RunConfigValue>
  | { readonly [key: string]: RunConfigValue };

export type RunConfigObject = { readonly [key: string]: RunConfigValue };

/** Deterministic key-sorted JSON serialization so object key order never drifts run hashes. */
export const canonicalizeRunConfig = (value: RunConfigValue): string => {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeRunConfig(item)).join(",")}]`;
  }
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, item]) => `${JSON.stringify(k)}:${canonicalizeRunConfig(item)}`).join(",")}}`;
};

/**
 * Compute the canonical SHA-256 hash of a frozen workflow RunConfig object.
 * Imprint this hash into RunManifest and durable Activity idempotency keys so
 * GEPA and Multi-Arm Bandits have exact provenance for every behavioral knob.
 */
export const hashRunConfig = (runConfig: RunConfigObject): string =>
  createHash("sha256").update(canonicalizeRunConfig(runConfig)).digest("hex");

export const buildConfigAwareActivityKey = (
  runId: string,
  stageId: string,
  runConfigSha256: string,
): string => `${runId}:${stageId}:${runConfigSha256.slice(0, 12)}`;
