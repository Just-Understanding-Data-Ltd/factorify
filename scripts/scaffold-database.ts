import { setupPrompts } from "./setup-lib";
import { command } from "./process";
import { stdin } from "node:process";
import { Effect } from "effect";
import { LocalRuntimeLive, WorktreeState } from "@tx-agent-kit/local-runtime";
import {
  parseScaffoldDatabaseArgs,
  readDatabaseSelection,
  isDatabaseProvider,
  scaffoldDatabase,
} from "./scaffold-database-lib";
const root = await Effect.runPromise(
  Effect.gen(function* () {
    const state = yield* WorktreeState;
    return yield* state.repositoryRoot();
  }).pipe(Effect.provide(LocalRuntimeLive)),
);
const parsed = parseScaffoldDatabaseArgs(process.argv.slice(2));
let choice = parsed.choice;
if (choice === "status") {
  const selection = await readDatabaseSelection(root);
  console.log(
    `Database: ${selection.provider}. User decision: ${selection.decision ?? "undecided"}.`,
  );
} else {
  if (!choice) {
    if (!stdin.isTTY)
      throw new Error(
        "Choose explicitly: pnpm scaffold:database d1|postgres [--no-generate]",
      );
    choice = await setupPrompts.database();
  }
  if (!isDatabaseProvider(choice))
    throw new Error(
      "Usage: pnpm scaffold:database [d1|postgres|status] [--no-generate]",
    );
  await scaffoldDatabase(root, choice);
  console.log(
    `Selected ${choice}. AGENTS.md and CLAUDE.md record the decision. Existing database data was preserved.`,
  );
  if (!parsed.noGenerate) {
    process.chdir(root);
    await command("pnpm", ["db:generate"]);
  }
  console.log(
    choice === "postgres"
      ? "Configure Hyperdrive IDs for deployment and local Postgres connection variables. See docs/DATABASE.md."
      : "Next: pnpm db:migrate:local",
  );
}
