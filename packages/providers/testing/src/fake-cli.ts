/** Stands in for an agent that is started once per turn: it prints recorded lines and exits. */
import { answerOfTool } from "./fake-tools.ts";
import { args, note, noteStart, startStubbornHelper, written } from "./fake-record.ts";

noteStart();
const listing = args.includes(written("listingArgument") ?? "") ? written("listing") : undefined;
const hangs = listing === undefined && written("hangs") !== undefined;
process.stdin.on("data", (text) => note("seen", String(text)));
if (hangs) startStubbornHelper();
process.stdin.on("end", async () => {
  const lines = written("lines") ?? "";
  const told = listing === undefined ? await answerOfTool() : undefined;
  process.stdout.write(listing ?? (told === undefined ? lines : lines.replaceAll("Hello there", told)));
  if (hangs) setInterval(() => undefined, 1_000);
  if (listing !== undefined || hangs) return;
  process.stderr.write(written("stderr") ?? "");
  process.exitCode = Number(written("exitCode"));
});
