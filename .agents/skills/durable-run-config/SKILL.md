---
name: durable-run-config
description: Keep every setting that changes what a Factorify run does inside the run itself, in its input or its arm, so it is hashed, replays the same way and can be compared. Use when writing, reviewing or changing a Factorify workflow, a step, a factory definition or a vertical plugin.
---

# Settings belong to the run

A workflow takes what decides its behaviour from its run, and from nowhere else. All of it is saved with the run when it is queued, and nothing changes it after that.

| Where | What belongs there | Who sets it |
| --- | --- | --- |
| `payload` | What this one item is about: a topic, a length, a seed | Whoever queues the run, checked against the workflow's `payload` schema |
| `settings` of `RunContext` | How the work is done, and what you want to compare: tone, temperature, voice, number of drafts. The arm also says which model answers | The arm the bandit, or the person who queued the run, chose, checked against the factory's `settings` |
| `rubric`, `passMark` of `RunContext` | What the work is judged by | The factory's rubric, as it stood when the run was queued |

The factory's `approval` is not saved with the run. A change counts at once for runs under way, so that a person can be asked from now on. A workflow cannot read it.

## Why

1. **Results can be trusted.** The control plane keeps `runConfig` (the payload, the factory, the arm and the priority) and its `runConfigSha256` in the run's manifest, next to the arm's settings. A setting read from anywhere else is in none of them, so two runs that differed look the same to the bandit.
2. **A replay takes the same path.** The worker calls the workflow from the top after every wait, retry, crash or move. A setting that changed meanwhile would ask for other steps than the run already did.
3. **An optimizer can see what it may change.** With every setting named in one place, a change in score can be put down to a setting.

## Rules

1. **Name every setting.** A number or a model name in a handler that someone may want to change is a setting: put it in the `payload` or in the factory's `settings`.
2. **Declare it with a schema.** Then an arm that sets something else does not compile, one that a person or a proposal makes is refused when it is saved, and a run whose arm does not fit fails before it does anything:
   ```ts
   const Look = { tone: Schema.Literals(["direct", "dry"]), drafts: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(3))) };

   const { settings } = yield* RunContext; // in the workflow
   const { tone, drafts } = yield* settings(Look);

   defineFactory({ workflow: Article, layer: ArticleLive, settings: Look });
   ```
   A workflow made with the short form `workflow` has its `input` and `settings` in its options, and reads them as its first argument and as `run.settings`.
   An older one reads `run.arm`, which is plain JSON: narrow each value there and fall back to a default. A setting that is new to a workflow with runs under way needs a default, or a new version.
3. **Read no setting from the machine.** No `process.env`, file or global default in a workflow or a step. Workers differ, and the run would not say which value it got.
4. **No clock and no randomness between steps.** Pass a seed in the `payload`, wait with `DurableClock.sleep`, and read the time in a step that returns it.
5. **No secrets.** The payload, the arm and every step's result are stored and shown in the workbench. Keys and tokens stay with the worker.
6. **A new value is a new arm.** Never change the settings of an arm that has results. They belong to the settings it had.
7. **Pass a step's `idempotencyKey`** to any service that charges money or that others see. [Not doing things twice](../../../docs/WORKFLOWS.md#not-doing-things-twice) says when it stays the same, and how a step that was sent back does new work.
