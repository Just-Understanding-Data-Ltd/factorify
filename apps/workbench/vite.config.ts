import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath, URL } from "node:url";
import { defineConfig } from "vite";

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
    proxy: {
      "/v1": "http://127.0.0.1:4310",
      "/health": "http://127.0.0.1:4310",
    },
  },
});
