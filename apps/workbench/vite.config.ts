import tailwindcss from "@tailwindcss/vite";
import { existsSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import { defineConfig } from "vite";

// A linked worktree has its own ports (`pnpm worktree setup`); the main checkout uses the defaults.
const devEnv = fileURLToPath(new URL("../../.factorify/dev.env", import.meta.url));
if (existsSync(devEnv)) process.loadEnvFile(devEnv);
const controlPlane = `http://127.0.0.1:${process.env["FACTORIFY_PORT"] ?? "4310"}`;

export default defineConfig({
  plugins: [tailwindcss()],
  resolve: {
    alias: {
      "@wb": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("/node_modules/effect/dist/ui/")) {
            return "vendor-effect-ui";
          }
          if (id.includes("/node_modules/effect/")) {
            return "vendor-effect";
          }
          return undefined;
        },
      },
    },
  },
  server: {
    host: "127.0.0.1",
    port: Number(process.env["FACTORIFY_WORKBENCH_PORT"] ?? "4311"),
    strictPort: true,
    proxy: {
      "/v1": controlPlane,
      "/health": controlPlane,
    },
  },
});
