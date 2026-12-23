/** Stands in for an agent that is started once per turn: it prints recorded lines and exits. */
import { withToolAnswer } from "./fake-tools.ts";
import { note, noteStart, startStubbornHelper, written } from "./fake-record.ts";

noteStart();
const hangs = written("hangs") !== undefined;
process.stdin.on("data", (text) => note("seen", String(text)));
if (hangs) startStubbornHelper();
process.stdin.on("end", async () => {
  process.stdout.write(await withToolAnswer(written("lines") ?? ""));
  if (hangs) return void setInterval(() => undefined, 1_000);
  process.stderr.write(written("stderr") ?? "");
  process.exitCode = Number(written("exitCode"));
});
