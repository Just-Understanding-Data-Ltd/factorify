import selection from "./database.config.json";
import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: selection.provider === "postgres" ? "postgresql" : "sqlite",
  schema:
    "./packages/domains/{spend,agents,bandit-arms,annotations,eval-results,rubrics,factory-runs,factories,hosts,queues,automation,credits,feature-board,outbox,audit,email,native-jobs}/src/{schema,schema.internal}.ts",
  out: `./packages/db/migrations/${selection.provider}/tenant`,
});
