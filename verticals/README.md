# Verticals

A vertical is a plugin with your own factories: their workflows, prompts, rubrics and arms. Factorify's core knows nothing about any of them.

- `verticals/example/` is in git. It is the one to copy.
- Every other folder here is git-ignored, so your prompts and settings never reach the repository.

Each vertical is a folder with an `index.ts` (or `index.mjs`) that exports its plugin:

```ts
import { defineFactory, definePlugin } from "@factorify/sdk";

export default definePlugin({
  id: "my-work",
  name: "My work",
  factories: [defineFactory({ id: "reports", name: "Report", outputType: "text/markdown", workflow: report, rubric, arms })],
});
```

`definePlugin` checks the types of everything in it. The control plane reads the factories, rubrics and arms, and workers carry out the workflows, so both must have your vertical and both must be restarted after you change it. Its `review` folder can hold [the pages its runs are reviewed on](../docs/WORKFLOWS.md#a-review-page-of-your-own), which are built into the workbench.

Set `FACTORIFY_VERTICALS_DIR` to keep verticals in another folder, such as one [in a project of your own](../docs/WORKFLOWS.md#in-a-project-of-your-own). Set it for the workbench's build too.

[Writing workflows](../docs/WORKFLOWS.md) explains how to write and test one.

`pnpm type-check`, `pnpm lint:effect` and `pnpm test` cover every vertical in your checkout, private ones too. CI only has the example, so run `pnpm check` before you rely on a change to your own.
