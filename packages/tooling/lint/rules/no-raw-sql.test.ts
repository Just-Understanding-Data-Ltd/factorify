import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";
import { resolve } from "node:path";
import rule from "./no-raw-sql.mjs";

RuleTester.describe = describe;
RuleTester.it = it;
const root = process.cwd();
const app = resolve(root, "packages/application/src/features/runs/use-cases.ts");
const route = resolve(root, "apps/control-plane/src/routes-runs.ts");
const domain = resolve(root, "packages/domains/queues/src/service.ts");
const legacyFile = "packages/application/src/platform/db/sqlite.ts";

new RuleTester({ cwd: root }).run("no-raw-sql", rule, {
  valid: [
    { filename: domain, code: "db.run(`UPDATE queues SET status = ? WHERE id = ?`, [s, id]);" },
    { filename: domain, code: "import { DatabaseSync } from 'node:sqlite';" },
    { filename: app, code: "const message = 'Delete the schedule first'; const t = `Update ${name}`;" },
    { filename: app, code: "const label = 'SELECT a factory';" },
    { filename: app, code: "const help = 'select a factory from the list'; print('Update it, then set the rest');" },
    { filename: app, code: "db.all(sql`${runs.status} = ${status} and exists (${open})`);" },
    { filename: resolve(root, legacyFile), code: "db.get(`SELECT id FROM runs WHERE id = ?`, [id]);", options: [{ legacy: [legacyFile] }] },
    { filename: resolve(root, "apps/control-plane/src/arm-config.test.ts"), code: "db.raw.prepare(`SELECT id FROM runs`).all();" },
  ],
  invalid: [
    { filename: app, code: "db.get(`SELECT id, status FROM factory_runs WHERE id = ?`, [id]);", errors: 1 },
    { filename: route, code: "raw.prepare('INSERT INTO audit_log (id) VALUES (?)').run(id);", errors: 1 },
    { filename: app, code: "const SQL = `\n  UPDATE factory_runs SET status = 'x' WHERE id = ?`;", errors: 1 },
    { filename: app, code: "raw.exec('BEGIN IMMEDIATE');", errors: 1 },
    { filename: route, code: "import { DatabaseSync } from 'node:sqlite';", errors: 1 },
    { filename: app, code: "db.all(`WITH latest AS (SELECT 1) SELECT * FROM latest`);", errors: 1 },
    { filename: app, code: "db.all(sql`select id from ${runs}`);", errors: 1 },
    { filename: app, code: "db.run(sql`UPDATE ${runs} SET status = ${status}`);", errors: 1 },
    { filename: app, code: "db.run('delete from factory_runs');", errors: 1 },
    { filename: app, code: "db.run(sql.raw('insert into audit_log (id) values (1)'));", errors: 1 },
  ],
});
