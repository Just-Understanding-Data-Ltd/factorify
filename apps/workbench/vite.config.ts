import tailwindcss from "@tailwindcss/vite";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { defineConfig, type Plugin } from "vite";

const repo = fileURLToPath(new URL("../..", import.meta.url));

// A linked worktree has its own ports (`pnpm worktree setup`); the main checkout uses the defaults.
const devEnv = join(repo, ".factorify/dev.env");
if (existsSync(devEnv)) process.loadEnvFile(devEnv);
const controlPlane = `http://127.0.0.1:${process.env["FACTORIFY_PORT"] ?? "4310"}`;

// The verticals bring the pages their runs are reviewed on (src/features/review/review-pages.ts). A linked worktree has links to the private ones.
const verticals = resolve(repo, process.env["FACTORIFY_VERTICALS_DIR"] ?? "verticals");
const linkedTo = (existsSync(verticals) ? readdirSync(verticals) : [])
  .map((name) => join(verticals, name))
  .filter((path) => existsSync(path))
  .map((path) => realpathSync(path));

/** Has Tailwind read the review pages too: they are outside this package, and git ignores most of them. */
const reviewPageStyles: Plugin = {
  name: "factorify:review-page-styles",
  enforce: "pre",
  transform: (code, id) => (id.endsWith("/src/style.css") ? `${code}\n@source "${verticals}/*/review/*.ts";\n` : undefined),
};

export default defineConfig({
  plugins: [reviewPageStyles, tailwindcss()],
  resolve: {
    alias: {
      "@wb": join(repo, "apps/workbench/src"),
      "@verticals": verticals,
    },
    // A page from another checkout still runs in this workbench, on its Effect.
    dedupe: ["effect", "@factorify/sdk"],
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
    fs: { allow: [repo, verticals, ...linkedTo] },
    proxy: {
      "/v1": controlPlane,
      "/health": controlPlane,
    },
  },
});
