import { observabilityStack } from "./observability-stack";
import { command } from "./process";
const stack = await observabilityStack();
const cleanup = async () => {
  await stack.close();
};
process.once("SIGINT", () => {
  void cleanup().finally(() => process.exit(130));
});
process.once("SIGTERM", () => {
  void cleanup().finally(() => process.exit(143));
});
try {
  process.env.OBSERVABILITY_TEST = "true";
  process.env.OTEL_TEST_URLS = JSON.stringify(stack.urls);
  await command("pnpm", [
    "exec",
    "vitest",
    "run",
    "--config",
    "vitest.observability.config.ts",
  ]);
  await command("pnpm",["exec","vitest","run","--config","vitest.native-observability.config.ts"]);
} finally {
  await cleanup();
}
