import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildOpenApiSpec, renderInstrumentationMarkdown, renderWorkerApiMarkdown } from "./api-docs";
import { renderInvariantDocs } from "./invariant-docs";

const docsDir = resolve(process.cwd(), "docs");
mkdirSync(docsDir, { recursive: true });
writeFileSync(resolve(docsDir, "WORKER-API.md"), renderWorkerApiMarkdown(), "utf8");
writeFileSync(resolve(docsDir, "INSTRUMENTATION.md"), renderInstrumentationMarkdown(), "utf8");
writeFileSync(
  resolve(docsDir, "openapi.control-plane.json"),
  `${JSON.stringify(buildOpenApiSpec(), null, 2)}\n`,
  "utf8",
);
for (const [path, page] of renderInvariantDocs(resolve(docsDir, "tx"))) writeFileSync(path, page, "utf8");
console.log("Synced docs/WORKER-API.md, docs/INSTRUMENTATION.md, docs/openapi.control-plane.json, and docs/tx");
