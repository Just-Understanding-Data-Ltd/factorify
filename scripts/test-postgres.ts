import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migratePostgres } from "./postgres-migrations";
import { postgresBindings, connectionVariable } from "./postgres-connections";
const exec = promisify(execFile);
/** An invocation-owned container, never a developer database or existing service. */
export async function testPostgres() {
  const name = `tx-edge-test-${randomUUID()}`;
  const stopSync = () => {
    try {
      execFileSync("docker", ["rm", "-f", name], {
        stdio: "ignore",
        timeout: 20000,
      });
    } catch {
      /* Already disposed. */
    }
  };
  const dispose = async () => {
    process.removeListener("exit", stopSync);
    try {
      await exec("docker", ["rm", "-f", name]);
    } catch {
      /* Already disposed. */
    }
  };
  await exec("docker", [
    "run",
    "--detach",
    "--rm",
    "--name",
    name,
    "--publish",
    "127.0.0.1::5432",
    "--env",
    "POSTGRES_HOST_AUTH_METHOD=trust",
    "postgres:17-alpine",
  ]);
  process.once("exit", stopSync);
  try {
    const port = (await exec("docker", ["port", name, "5432/tcp"])).stdout
      .trim()
      .split(":")
      .at(-1);
    const base = `postgres://postgres:test-only@127.0.0.1:${port}`;
    const pool = new Pool({ connectionString: `${base}/postgres`, max: 1 });
    try {
      const deadline = Date.now() + 30000;
      while (true) {
        try {
          await pool.query("SELECT 1");
          break;
        } catch (error) {
          if (Date.now() > deadline) throw error;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      for (const binding of postgresBindings)
        await pool.query(`CREATE DATABASE ${binding.toLowerCase()}`);
    } finally {
      await pool.end();
    }
    const urls = Object.fromEntries(
      postgresBindings.map((binding) => [
        binding,
        `${base}/${binding.toLowerCase()}`,
      ]),
    );
    for (const binding of postgresBindings) {
      process.env[connectionVariable(binding)] = urls[binding];
      await migratePostgres(
        urls[binding],
        binding === "CONTROL_DB" ? "control" : "tenant",
      );
    }
    return { urls, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}
