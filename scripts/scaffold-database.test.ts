import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import {
  parseScaffoldDatabaseArgs,
  runtimeSelectorSource,
  scaffoldDatabase,
  type DatabaseProvider,
} from "./scaffold-database-lib";

async function seedCompiledProviders(
  root: string,
  providers: readonly DatabaseProvider[] = ["d1", "postgres"],
) {
  for (const provider of providers) {
    const dir = join(root, "packages/runtime/src/providers", provider);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "driver.ts"),
      `export const driverProvider = "${provider}";\n`,
    );
    await writeFile(
      join(dir, "schema.ts"),
      `export const schemaProvider = "${provider}";\n`,
    );
  }
}

describe("database scaffolding", () => {
  it("switches a fresh clone both ways using 1-line runtime selectors, records the decision and preserves existing resources", async () => {
    const root = await mkdtemp(join(tmpdir(), "edge-database-switch-"));
    try {
      await seedCompiledProviders(root);
      await writeFile(
        join(root, "packages/runtime/src/driver.ts"),
        runtimeSelectorSource("d1", "driver"),
      );
      await writeFile(
        join(root, "packages/runtime/src/schema.ts"),
        runtimeSelectorSource("d1", "schema"),
      );
      await mkdir(join(root, "packages/db"), { recursive: true });
      await writeFile(
        join(root, "AGENTS.md"),
        "# Project\n\n<!-- database:decision:start -->\nUnset\n<!-- database:decision:end -->\n",
      );
      await writeFile(
        join(root, "database.config.json"),
        JSON.stringify({ provider: "d1", decision: null }),
      );
      for (const app of ["api", "worker"]) {
        await mkdir(join(root, `apps/${app}`), { recursive: true });
        const resources = {
          d1_databases: [
            {
              binding: "CONTROL_DB",
              database_name: "custom-control",
              database_id: "real-d1-id",
              migrations_dir: "../../packages/db/migrations/d1/control",
            },
            {
              binding: "SHARD_0",
              database_name: "custom-0",
              database_id: "real-shard-id",
            },
            {
              binding: "SHARD_1",
              database_name: "custom-1",
              database_id: "real-shard-1",
            },
          ],
        };
        await writeFile(
          join(root, `apps/${app}/wrangler.jsonc`),
          JSON.stringify({
            name: `custom-${app}`,
            ...resources,
            env: { staging: resources },
            vars: { CUSTOM: "keep" },
          }),
        );
      }

      await scaffoldDatabase(root, "postgres");
      expect(
        await readFile(join(root, "packages/runtime/src/driver.ts"), "utf8"),
      ).toBe('export * from "./providers/postgres/driver.js";\n');
      expect(
        await readFile(join(root, "packages/runtime/src/schema.ts"), "utf8"),
      ).toBe('export * from "./providers/postgres/schema.js";\n');
      expect(
        await readFile(
          join(root, "packages/runtime/src/providers/postgres/driver.ts"),
          "utf8",
        ),
      ).toBe('export const driverProvider = "postgres";\n');
      let config = JSON.parse(
        await readFile(join(root, "apps/api/wrangler.jsonc"), "utf8"),
      );
      expect(config.d1_databases).toBeUndefined();
      expect(
        config.hyperdrive.map((d: { binding: string }) => d.binding),
      ).toEqual(["CONTROL_DB", "SHARD_0", "SHARD_1"]);
      expect(config.env.staging.hyperdrive).toHaveLength(3);
      expect(config.vars.CUSTOM).toBe("keep");
      expect(await readFile(join(root, "AGENTS.md"), "utf8")).toContain(
        "User decision: postgres",
      );

      config.hyperdrive[0].id = "real-hyperdrive-id";
      await writeFile(
        join(root, "apps/api/wrangler.jsonc"),
        JSON.stringify(config),
      );

      await scaffoldDatabase(root, "d1");
      expect(
        await readFile(join(root, "packages/runtime/src/driver.ts"), "utf8"),
      ).toBe('export * from "./providers/d1/driver.js";\n');
      expect(
        await readFile(join(root, "packages/runtime/src/schema.ts"), "utf8"),
      ).toBe('export * from "./providers/d1/schema.js";\n');
      config = JSON.parse(
        await readFile(join(root, "apps/api/wrangler.jsonc"), "utf8"),
      );
      expect(config.d1_databases[0].database_id).toBe("real-d1-id");
      expect(config.hyperdrive).toBeUndefined();
      expect(
        JSON.parse(await readFile(join(root, "database.config.json"), "utf8")),
      ).toEqual({ provider: "d1", decision: "d1" });

      await scaffoldDatabase(root, "postgres");
      expect(
        await readFile(join(root, "packages/runtime/src/driver.ts"), "utf8"),
      ).toBe('export * from "./providers/postgres/driver.js";\n');
      expect(
        await readFile(join(root, "packages/runtime/src/schema.ts"), "utf8"),
      ).toBe('export * from "./providers/postgres/schema.js";\n');
      config = JSON.parse(
        await readFile(join(root, "apps/api/wrangler.jsonc"), "utf8"),
      );
      expect(config.hyperdrive[0].id).toBe("real-hyperdrive-id");
      expect(
        JSON.parse(await readFile(join(root, "database.config.json"), "utf8")),
      ).toEqual({ provider: "postgres", decision: "postgres" });

      await scaffoldDatabase(root, "d1", false);
      expect(
        await readFile(join(root, "packages/runtime/src/driver.ts"), "utf8"),
      ).toBe('export * from "./providers/d1/driver.js";\n');
      expect(
        JSON.parse(await readFile(join(root, "database.config.json"), "utf8")),
      ).toEqual({ provider: "d1", decision: null });
      expect(await readFile(join(root, "AGENTS.md"), "utf8")).toContain(
        "User decision: undecided.",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects invalid provider choices before writing anything", async () => {
    await expect(scaffoldDatabase("/unused", "mysql")).rejects.toThrow(
      "Expected d1 or postgres",
    );
  });

  it("protects modified generated runtime selector code", async () => {
    const root = await mkdtemp(join(tmpdir(), "edge-database-custom-"));
    try {
      await seedCompiledProviders(root);
      await writeFile(
        join(root, "database.config.json"),
        JSON.stringify({ provider: "d1", decision: "d1" }),
      );
      await writeFile(
        join(root, "packages/runtime/src/driver.ts"),
        "custom runtime code",
      );
      await expect(scaffoldDatabase(root, "postgres")).rejects.toThrow(
        "Preserve customisations",
      );
      expect(
        await readFile(join(root, "packages/runtime/src/driver.ts"), "utf8"),
      ).toBe("custom runtime code");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails closed when a compiled provider module is missing", async () => {
    const root = await mkdtemp(join(tmpdir(), "edge-database-missing-"));
    try {
      await seedCompiledProviders(root, ["d1"]);
      await writeFile(
        join(root, "database.config.json"),
        JSON.stringify({ provider: "d1", decision: "d1" }),
      );
      await writeFile(
        join(root, "packages/runtime/src/driver.ts"),
        runtimeSelectorSource("d1", "driver"),
      );
      await writeFile(
        join(root, "packages/runtime/src/schema.ts"),
        runtimeSelectorSource("d1", "schema"),
      );
      await expect(scaffoldDatabase(root, "postgres")).rejects.toThrow(
        "Missing compiled database provider module",
      );
      expect(
        await readFile(join(root, "packages/runtime/src/driver.ts"), "utf8"),
      ).toBe(runtimeSelectorSource("d1", "driver"));
      expect(
        JSON.parse(await readFile(join(root, "database.config.json"), "utf8")),
      ).toEqual({ provider: "d1", decision: "d1" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails before changing files when a runtime lock exists", async () => {
    const root = await mkdtemp(join(tmpdir(), "edge-database-lock-"));
    try {
      await mkdir(join(root, "state.lock"));
      await expect(scaffoldDatabase(root, "postgres")).rejects.toThrow(
        "runtime",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("parses --no-generate flag cleanly and rejects unknown flags", () => {
    expect(parseScaffoldDatabaseArgs(["d1"])).toEqual({
      choice: "d1",
      noGenerate: false,
    });
    expect(parseScaffoldDatabaseArgs(["d1", "--no-generate"])).toEqual({
      choice: "d1",
      noGenerate: true,
    });
    expect(parseScaffoldDatabaseArgs(["--no-generate", "postgres"])).toEqual({
      choice: "postgres",
      noGenerate: true,
    });
    expect(() => parseScaffoldDatabaseArgs(["d1", "--unknown"])).toThrow(
      "Unknown option",
    );
  });
});
