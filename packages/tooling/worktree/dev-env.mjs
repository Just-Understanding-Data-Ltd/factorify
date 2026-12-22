// @ts-check
// Preloaded by the `pnpm factorify*` scripts: a linked worktree's own ports, when it has been set up.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const file = fileURLToPath(new URL("../../../.factorify/dev.env", import.meta.url));
if (existsSync(file)) process.loadEnvFile(file);
