import selection from "../database.config.json";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { command } from "./process";
const list = async (plane: string) => {
  try {
    return await readdir(
      `packages/db/migrations/${selection.provider}/${plane}`,
    );
  } catch {
    return [];
  }
};
for (const plane of ["control", "tenant"]) {
  const before = new Set(await list(plane));
  await command("pnpm", [
    "exec",
    "drizzle-kit",
    "generate",
    "--config",
    `drizzle.${plane}.config.ts`,
  ]);
  let invariants = await readFile(
    `packages/domains/${plane === "tenant" ? "credits" : "organization"}/${selection.provider === "postgres" ? "invariants.postgres.sql" : "invariants.sql"}`,
    "utf8",
  );
  if (plane === "tenant" && selection.provider === "postgres")
    invariants +=
      "\n" +
      (await readFile(
        "packages/domains/outbox/invariants.postgres.sql",
        "utf8",
      ));
  const drops =
    selection.provider === "postgres"
      ? ""
      : Array.from(
          invariants.matchAll(/CREATE TRIGGER ([a-z_]+)/g),
          ([, name]) => `DROP TRIGGER IF EXISTS ${name};`,
        ).join("\n");
  for (const directory of await list(plane))
    if (!before.has(directory)) {
      const path = `packages/db/migrations/${selection.provider}/${plane}/${directory}/migration.sql`;
      await writeFile(
        path,
        `${drops}\n${await readFile(path, "utf8")}\n${invariants}`,
      );
    }
}
