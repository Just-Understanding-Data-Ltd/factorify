import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { tempDir } from "@factorify/testing/testing";
import { boot, readJson } from "./testing";


const Config = Schema.Struct({
  config: Schema.Struct({ workers: Schema.Struct({ leaseReclaimTtlSec: Schema.Number }) }),
  warnings: Schema.Array(Schema.Struct({ line: Schema.Number, setting: Schema.String, message: Schema.String })),
});

describe("settings in config.toml that do nothing", () => {
  it("are named in the log at the start and in GET /v1/config, and never stop the start", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "config.toml"), "[storage]\nr2_backup_required = true\n[workers]\nlease_reclaim_ttl_sec = 20\n");
    const { base, log } = await boot({ dir });
    const warned = log.filter((line) => line.includes("config.toml"));
    expect(warned).toEqual([
      expect.stringMatching(/config\.toml, line 2: storage\.r2_backup_required does nothing any more\. .*only when R2_ACCOUNT_ID/),
      expect.stringMatching(/config\.toml, line 4: workers\.lease_reclaim_ttl_sec cannot be 20, so 60 is used\.$/),
    ]);
    const { config, warnings } = await readJson(fetch(`${base}/v1/config`), Config);
    expect(config.workers.leaseReclaimTtlSec).toBe(60);
    expect(warnings.map(({ line, setting }) => [line, setting])).toEqual([
      [2, "storage.r2_backup_required"],
      [4, "workers.lease_reclaim_ttl_sec"],
    ]);
  });

  it("are none in the file the control plane writes at its first start", async () => {
    const { base, log } = await boot();
    expect((await readJson(fetch(`${base}/v1/config`), Config)).warnings).toEqual([]);
    expect(log.filter((line) => line.includes("config.toml"))).toEqual([]);
  });
});

const Health = Schema.Struct({ version: Schema.String, pageBuilt: Schema.Boolean });

describe("the workbench's page", () => {
  const build = "pnpm --filter @factorify/workbench build";
  const about = (log: ReadonlyArray<string>) => log.filter((line) => line.includes("workbench"));

  it("is missed in the log at the start, and `/` says how to build it until it is there", async () => {
    const webDistDir = join(tempDir(), "<dist>");
    const { base, log } = await boot({ webDistDir });
    expect(about(log)).toEqual([expect.stringContaining(build)]);

    for (const path of ["/", "/annotate/run_1"]) {
      const missing = await fetch(`${base}${path}`);
      expect(missing.status, path).toBe(503);
      expect(missing.headers.get("content-type"), path).toContain("text/html");
      const page = await missing.text();
      expect(page, path).toContain(build);
      expect(page, path).toContain("&lt;dist&gt;");
    }
    expect((await fetch(`${base}/v1/nothing`)).status).toBe(404);
    expect(await readJson(fetch(`${base}/health`), Health)).toMatchObject({ pageBuilt: false });

    // Built while the control plane runs, taken away, and built again: each request looks for itself.
    for (const words of ["first", "second"]) {
      mkdirSync(webDistDir);
      writeFileSync(join(webDistDir, "index.html"), `<title>${words}</title>`);
      const built = await fetch(`${base}/annotate/run_1`);
      expect(built.status).toBe(200);
      expect(await built.text()).toBe(`<title>${words}</title>`);
      expect(await readJson(fetch(`${base}/health`), Health)).toMatchObject({ pageBuilt: true });
      rmSync(webDistDir, { recursive: true });
      expect((await fetch(`${base}/`)).status).toBe(503);
    }
  });

  it("is not missed when it is there", async () => {
    const webDistDir = join(tempDir(), "dist");
    mkdirSync(webDistDir);
    writeFileSync(join(webDistDir, "index.html"), "<title>built</title>");
    const { log } = await boot({ webDistDir });
    expect(about(log)).toEqual([]);
  });
});

it("says which address is taken, and starts nothing", async () => {
  const { srv } = await boot();
  await expect(boot({ port: srv.port })).rejects.toThrow(`Cannot listen on 127.0.0.1:${srv.port}: `);
});

describe("the control plane's version", () => {
  it("is what it was started from, in /health", async () => {
    const { base } = await boot({ version: "1.4.0+0a1b2c3" });
    expect(await readJson(fetch(`${base}/health`), Health)).toMatchObject({ version: "1.4.0+0a1b2c3" });
  });
});
