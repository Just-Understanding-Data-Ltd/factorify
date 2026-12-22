/** Stands in for an agent that is started once per turn: it prints recorded lines and exits. */
import { appendFileSync } from "node:fs";
import { readPlan, type RecordFiles, startStubbornHelper } from "./fake-record.ts";

export interface CliPlan extends RecordFiles {
  readonly lines: ReadonlyArray<string>;
  readonly stderr: string;
  readonly exitCode: number;
  /** Printed instead when it is started with this argument, to say which models it has. */
  readonly listing?: { readonly argument: string; readonly lines: ReadonlyArray<string> };
  /** Prints its lines and then never ends. */
  readonly hangs: boolean;
}

const { plan, args } = readPlan<CliPlan>();
const listing = plan.listing && args.includes(plan.listing.argument) ? plan.listing : undefined;
process.stdin.on("data", (text) => appendFileSync(plan.seen, String(text)));
if (plan.hangs && !listing) startStubbornHelper(plan);
process.stdin.on("end", () => {
  if (listing) return process.stdout.write(listing.lines.map((line) => `${line}\n`).join(""));
  process.stdout.write(plan.lines.map((line) => `${line}\n`).join(""));
  process.stderr.write(plan.stderr);
  if (plan.hangs) return setInterval(() => undefined, 1_000);
  return (process.exitCode = plan.exitCode);
});
