import { fileURLToPath, URL } from "node:url";
import { createServer } from "vite";

/**
 * Loads the workbench's own modules in a test. They import each other as `@wb/...`, which the
 * repository's test runner does not know, so the app's bundler resolves them, as it does in the app.
 */
export const openWorkbench = () =>
  createServer({
    configFile: false,
    root: fileURLToPath(new URL("../..", import.meta.url)),
    resolve: { alias: { "@wb": fileURLToPath(new URL("..", import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    appType: "custom",
    logLevel: "error",
  });
