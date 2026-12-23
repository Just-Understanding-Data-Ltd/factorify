import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import { parse } from "yaml";

const Invariant = Schema.Struct({
  id: Schema.String,
  rule: Schema.String,
  enforcement: Schema.String,
  subsystem: Schema.String,
  test_ref: Schema.optionalKey(Schema.String),
});

const decodeDesign = Schema.decodeUnknownSync(
  Schema.Struct({
    kind: Schema.String,
    name: Schema.String,
    title: Schema.String,
    status: Schema.String,
    version: Schema.Number,
    problem_definition: Schema.String,
    goals: Schema.Array(Schema.String),
    architecture: Schema.String,
    data_model: Schema.String,
    invariants: Schema.Array(Invariant),
    failure_modes: Schema.Array(Schema.String),
    edge_cases: Schema.Array(Schema.String),
    retention: Schema.String,
    testing_strategy: Schema.String,
  }),
);
type Design = ReturnType<typeof decodeDesign>;

const bullets = (items: ReadonlyArray<string>) => items.map((item) => `- ${item}`).join("\n");

const table = (columns: ReadonlyArray<string>, rows: ReadonlyArray<ReadonlyArray<string>>) => {
  const [head, ...body] = [columns, ...rows].map((cells) => `| ${cells.join(" | ")} |`);
  const line = `|${columns.map((column) => "-".repeat(Math.max(column.length, 3) + 2)).join("|")}|`;
  return [head, line, ...body].join("\n");
};

const paragraphs = (...parts: ReadonlyArray<string>) => `${parts.map((part) => part.trimEnd()).join("\n\n")}\n`;

const renderDesign = (design: Design) =>
  paragraphs(
    `# ${design.title}`,
    `**Kind**: ${design.kind}\n**Status**: ${design.status}\n**Version**: ${design.version}`,
    "## Problem Definition",
    design.problem_definition,
    "## Goals",
    bullets(design.goals),
    "## Architecture",
    design.architecture,
    "## Data Model",
    design.data_model,
    "## Invariants",
    table(
      ["ID", "Rule", "Enforcement", "Reference"],
      design.invariants.map(({ id, rule, subsystem, enforcement, test_ref = "-" }) => [id, `${rule} (${subsystem})`, enforcement, test_ref]),
    ),
    "## Failure Modes",
    table(["ID", "Description", "Mitigation"], design.failure_modes.map((mode) => ["-", mode, "-"])),
    "## Edge Cases",
    table(["ID", "Description"], design.edge_cases.map((edge) => ["-", edge])),
    "## Retention",
    design.retention,
    "## Testing Strategy",
    design.testing_strategy,
  );

const tally = (names: ReadonlyArray<string>) =>
  bullets([...new Set(names)].map((name) => `${name}: ${names.filter((other) => other === name).length}`));

const renderIndex = (designs: ReadonlyArray<Design>) => {
  const invariants = designs.flatMap((design) => design.invariants);
  return paragraphs(
    "# Documentation Index",
    "The rules are written in `design/*.yml`. `pnpm docs:sync` makes these pages from them.",
    "## Design Documents",
    table(["Name", "Title", "Status"], designs.map(({ name, title, status }) => [`[${name}](design/${name}.md)`, title, status])),
    "## Invariant Summary",
    `**Total invariants**: ${invariants.length}`,
    "**By enforcement type**:",
    tally(invariants.map(({ enforcement }) => enforcement)),
    "**By subsystem**:",
    tally(invariants.map(({ subsystem }) => subsystem)),
  );
};

/** The pages of docs/tx by their path, made from the rules in its design folder. */
export const renderInvariantDocs = (folder: string): ReadonlyMap<string, string> => {
  const designs = readdirSync(join(folder, "design"))
    .filter((file) => file.endsWith(".yml"))
    .sort()
    .map((file) => decodeDesign(parse(readFileSync(join(folder, "design", file), "utf8"))));
  return new Map([
    ...designs.map((design): [string, string] => [join(folder, "design", `${design.name}.md`), renderDesign(design)]),
    [join(folder, "index.md"), renderIndex(designs)],
  ]);
};
