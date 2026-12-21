import selection from "./database.config.json";
import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: selection.provider === "postgres" ? "postgresql" : "sqlite",
  schema:
    "./packages/domains/{feedback,auth,organization,tenancy,billing}/src/{schema,schema.internal}.ts",
  out: `./packages/db/migrations/${selection.provider}/control`,
});
