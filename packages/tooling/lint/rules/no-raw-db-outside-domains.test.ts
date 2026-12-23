import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";
import { resolve } from "node:path";
import rule from "./no-raw-db-outside-domains.mjs";

RuleTester.describe = describe;
RuleTester.it = it;

const root = process.cwd();
const useCase = resolve(root, "packages/application/src/features/notes/use-cases.ts");
const app = resolve(root, "apps/control-plane/src/index.ts");
const domain = resolve(root, "packages/domains/notes/src/service.ts");

new RuleTester({ cwd: root }).run("no-raw-db-outside-domains", rule, {
  valid: [
    { filename: domain, code: "import { eq } from 'drizzle-orm'; db.select().from(notes); db.insert(notes).values({});" },
    {
      filename: resolve(root, "packages/application/src/features/notes/use-cases.test.ts"),
      code: "import { drizzle } from 'drizzle-orm/node-sqlite'; drizzle(raw).insert(notes).values({});",
    },
    { filename: resolve(root, "packages/application/src/testing.ts"), code: "db.select().from(notes);" },
    // Calls that only share a name with a query builder's.
    {
      filename: app,
      code: `
        headers.delete("tracestate");
        cleanups.delete(cleanup);
        Metric.update(counter, 1);
        createHash("sha256").update(value);
        inputElement.select();
      `,
    },
  ],
  invalid: [
    { filename: useCase, code: "import { drizzle } from 'drizzle-orm/node-sqlite'; drizzle(raw).select().from(notes);" },
    { filename: useCase, code: "import { drizzle } from 'drizzle-orm/node-sqlite'; const handle = drizzle(raw); handle.insert(notes).values(row);" },
    { filename: useCase, code: "import { drizzle } from 'drizzle-orm/node-sqlite'; const handle = drizzle(raw); handle.transaction((write) => write.delete(notes));" },
    { filename: useCase, code: "import { notes } from '@factorify/notes/schema'; db.delete(notes).where(eq(notes.id, id));" },
    { filename: app, code: "import { drizzle } from 'drizzle-orm/node-sqlite'; const client = drizzle(raw); client.delete(items);" },
    { filename: useCase, code: "deps.store.selectDistinct({ id: notes.id }).from(notes);" },
    { filename: useCase, code: "import { notes } from '@domains/notes/schema'; deps.store.$count(notes);" },
    { filename: useCase, code: "deps.store.delete(notes).run();" },
  ].map((example) => ({ ...example, errors: [{ messageId: "rawDb" }] })),
});
