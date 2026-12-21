import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildOpenApiSpec, renderInstrumentationMarkdown, renderWorkerApiMarkdown } from "./api-docs";

const docsDir = resolve(process.cwd(), "docs");
mkdirSync(docsDir, { recursive: true });
writeFileSync(resolve(docsDir, "WORKER-API.md"), renderWorkerApiMarkdown(), "utf8");
writeFileSync(resolve(docsDir, "INSTRUMENTATION.md"), renderInstrumentationMarkdown(), "utf8");
writeFileSync(
  resolve(docsDir, "openapi.control-plane.json"),
  `${JSON.stringify(buildOpenApiSpec(), null, 2)}\n`,
  "utf8",
);
console.log("Synced docs/WORKER-API.md, docs/INSTRUMENTATION.md, and docs/openapi.control-plane.json");
