import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { readJson, testServers } from "./test-http";

const { boot, tempDir } = testServers();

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
