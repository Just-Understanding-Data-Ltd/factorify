# Factorify Vertical Plugins

Keep Factorify core 100% modality- and domain-agnostic.
- `verticals/example/` is tracked in Git as the reference implementation of `FactorifyVerticalPlugin`.
- Any other directory under `verticals/<your-vertical>/` is gitignored so private prompts, avatars, voices, topics, and rubrics never leak into the core repository.

`pnpm type-check` and `pnpm lint:effect` cover every vertical in your checkout, private ones too. CI only has the example, so run `pnpm check` before you rely on a change to your own. Give the plugin its type, or its fields are not checked:

```ts
import type { FactorifyVerticalPlugin } from "../../packages/application/src/control-plane/schemas";

export const plugin: FactorifyVerticalPlugin = { /* ... */ };
```

In an `index.mjs`, put this above `export const plugin` instead:

```js
/** @type {import("../../packages/application/src/control-plane/schemas").FactorifyVerticalPlugin} */
```
