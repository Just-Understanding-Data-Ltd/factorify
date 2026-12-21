---
name: durable-run-config
description: Enforce embedding all non-secret durable workflow config variables inside a typed RunConfig object imprinted into the canonical run hash so the harness, Multi-Arm Bandits, and GEPA have complete provenance and deterministic replay. Use whenever authoring, reviewing, or mutating any Factorify workflow, stage activity, factory definition, or vertical plugin.
---

# Durable RunConfig & Hash-Imprinting Best Practices

When writing or reviewing any Factorify durable workflow (`effect/workflow`), stage activity, factory definition, or vertical plugin, **every behavioral configuration knob must be embedded inside the run's typed `runConfig` object and imprinted into `runConfigSha256` before Stage 1 begins.**

## Why This Invariant Exists

1. **GEPA Code + Trace Comprehension:** We intentionally allow GEPA to read our factory source code alongside execution traces. When every tunable knob (model, temperature, prompt/skill hashes, stitch window, seed, voice ID, rubric version, approval thresholds, retry counts) is declared explicitly in a typed `runConfig` schema, GEPA can see the exact search space in code and attribute wins/losses accurately to specific fields.
2. **Imprinted Into the Run Hash:** Computing `runConfigSha256 = sha256(canonicalJson(runConfig))` and imprinting it into `RunManifest` (and stage `Activity` idempotency keys) guarantees that changing any knob produces a distinct hash. Multi-Arm Bandits and GEPA Pareto frontiers never conflate runs that secretly differed by an untracked flag.
3. **Deterministic Durable Replay:** An `effect/workflow` run suspended on a `DurableDeferred` or restarted after a crash replays against its frozen `runConfig` rather than drifting if global defaults change mid-flight.

## Rules (Always Enforce)

1. **Declare a typed `RunConfig` Schema per factory:**
   - Include: `models` (code/critic/judge), `promptHashes`, `temperature`, `seed`, `media` (`voiceId`, `stitchWindow`, `lipsyncMode`), `rubric` (`rubricId`, `passThreshold`, `samples`), `approval` (`mode: "needs_human_approve" | "auto_approve"`, `minRubricScore`), and any domain-specific knobs.
   - Pass `runConfig` explicitly in the `Workflow` payload and freeze it into `RunManifest` before Stage 1.
2. **Imprint `runConfigSha256` into `RunManifest` and Activity keys:**
   - Always hash via canonical key-sorted JSON (`hashRunConfig(runConfig)` from `@tx-agent-kit/factories`) so property order never causes false hash churn.
   - Include `runConfigSha256.slice(0, 12)` in `Activity` idempotency keys when a config mutation should force re-execution instead of replaying stale output.
3. **Keep Secrets Strictly Out of `RunConfig`:**
   - Never embed API keys, OAuth tokens, R2 credentials, or `runtime.env` secrets inside `runConfig` or `RunManifest`. Inject secrets strictly through Effect service Layers (`AudioGenerationPort`, `StoragePort`, `AgentClient`).
4. **Ban Hidden Ambient Knobs Inside Workflow/Activity Code:**
   - Reject reading `process.env.*` for behavioral tuning (e.g. `process.env.MODEL`, `process.env.TEMP`, `process.env.RETRY_MAX`) inside workflow/activity bodies. Resolve defaults at submission time into `runConfig` once, freeze it, and read only `payload.runConfig.*` inside stages.
   - Reject unseeded `Math.random()` or wall-clock `Date.now()` branches inside workflow decisions; pass `runConfig.seed` and use `DurableClock`.
5. **GEPA Mutation Discipline:**
   - GEPA may mutate only explicit fields inside `runConfig` (and mutable prompt files referenced by `runConfig.promptHashes`), minting a new `candidate` `BanditArm` with a fresh `runConfigSha256`. Never mutate immutable invariants or hardcode ad-hoc branches inside stage code.

## Review Checklist

Before approving any workflow or stage PR:
- [ ] Are all behavioral knobs typed in `runConfig` (zero hidden `process.env` or magic hardcoded tuning constants)?
- [ ] Is `runConfigSha256` computed via canonical JSON and stored in `RunManifest`?
- [ ] Are all secrets excluded from `runConfig` and `RunManifest`?
- [ ] Does changing any single knob deterministically change `runConfigSha256`?
