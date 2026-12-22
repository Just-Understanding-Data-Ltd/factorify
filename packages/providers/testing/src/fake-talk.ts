/** Stands in for an agent that is talked to while its turn runs: it answers each command, a JSON line, with recorded lines. */
import { createInterface } from "node:readline";
import { note, noteStart, startStubbornHelper, written } from "./fake-record.ts";
import { withToolAnswer } from "./fake-tools.ts";
import { decodeCommand, decodePlan } from "./talk-plan.ts";

noteStart();
const { answers, dies, stays } = decodePlan(written("plan") ?? "");
const dieAfter = (what: string) => {
  if (dies?.after !== what) return;
  process.stderr.write(dies.stderr);
  process.exit(dies.exitCode);
};
dieAfter("start");
if (stays) setInterval(() => undefined, 1_000);

const input = createInterface({ input: process.stdin });
input.on("line", async (line) => {
  note("seen", `${line}\n`);
  const { type } = decodeCommand(line);
  if (stays && type === "prompt") startStubbornHelper();
  const lines = (answers[type] ?? []).map((answer) => `${answer}\n`).join("");
  process.stdout.write(type === "prompt" ? await withToolAnswer(lines) : lines, () => dieAfter(type));
});
