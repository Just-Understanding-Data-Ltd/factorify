/** Deciding what waits for a person, against a real control plane. */
import { expect, it } from "vitest";
import { parseJson } from "@factorify/testing/testing";
import { open } from "./testing";

/** A run that wrote a draft, was judged, and waits for these decisions. */
const waiting = async (cp: Awaited<ReturnType<typeof open>>, runId: string, title: string, ...reviews: ReadonlyArray<string>) => {
  await cp.push(runId, title);
  const attempt = await (await cp.worker()).take();
  await attempt.step("write");
  await attempt.judge("judge", 72);
  await attempt.askFor(...reviews);
};

it("lists what waits for a person in one workspace, and says of each run which one it belongs to", async () => {
  const cp = await open();
  await cp.post("/v1/queues/default/push", { factoryId: "example-editorial", workspaceId: "north", items: [{ runId: "run_north", title: "Northern rivers", payloadJson: "{}" }] });
  const attempt = await (await cp.worker()).take();
  await attempt.askFor("approve");
  await waiting(cp, "run_free", "Rivers of nobody", "approve");

  const all = (await cp.cli("review")).stdout;
  expect(all).toContain('run_north  "Northern rivers"  (example-editorial, workspace north)');
  expect(all).toContain('run_free  "Rivers of nobody"  (example-editorial)');
  const north = (await cp.cli("review", "--workspace", "north")).stdout;
  expect(north).toContain("run_north");
  expect(north).not.toContain("run_free");
  expect(north).toContain("1 run waits.");
  expect((await cp.cli("review", "--workspace", "south")).stdout).toBe('Nothing in workspace "south" waits for a person.\n');
  expect((await cp.cli("review", "--factory", "another", "--workspace", "north")).stdout).toBe('Nothing of "another" in workspace "north" waits for a person.\n');
  expect(parseJson((await cp.cli("review", "--workspace", "north", "--json")).stdout)).toMatchObject({ reviews: [{ runId: "run_north", workspaceId: "north" }] });
});

it("lists what waits for a person, and how to decide it", async () => {
  const cp = await open();
  expect(await cp.cli("review")).toEqual({ exitCode: 0, stdout: "Nothing waits for a person.\n", stderr: "" });
  await waiting(cp, "run_rivers", "Rivers of Europe", "approve");
  expect((await cp.cli("review")).stdout).toBe(
    [
      'run_rivers  "Rivers of Europe"  (example-editorial)',
      '  Has waited a moment for "approve". It scored 72, and the pass mark is 85.',
      "  May go back to write. Without --to it goes back to write.",
      "",
      '1 run waits. To decide: pnpm factorify approve <run>, reject <run>, or send-back <run> --note "what to change".',
      "",
    ].join("\n"),
  );
  expect((await cp.cli("review", "--factory", "another")).stdout).toBe('Nothing of "another" waits for a person.\n');
  const json = await cp.cli("review", "--json");
  expect(parseJson(json.stdout)).toMatchObject({ reviews: [{ runId: "run_rivers", review: "approve", steps: ["write"] }] });
});

it("says that a run fails a hard blocker, whatever it scored", async () => {
  const cp = await open();
  await cp.push("run_rivers", "Rivers of Europe");
  const attempt = await (await cp.worker()).take();
  await attempt.judge("judge", 90, 1);
  await attempt.askFor("approve");
  expect((await cp.cli("review")).stdout).toContain("It scored 90, and the pass mark is 85. It fails 1 hard blocker.\n");
});

it("approves a run by the beginning of its id, with a note", async () => {
  const cp = await open();
  await waiting(cp, "run_rivers", "Rivers of Europe", "approve");
  expect(await cp.cli("approve", "run_riv", "--note", "Good.")).toEqual({
    exitCode: 0,
    stdout: 'Approved "Rivers of Europe" (run_rivers). It goes on when a worker takes it.\n',
    stderr: "",
  });
  const again = await cp.cli("approve", "run_rivers");
  expect(again).toMatchObject({ exitCode: 1, stdout: "" });
  expect(again.stderr).toBe(
    '"Rivers of Europe" (run_rivers) does not wait for a person. It is queued, at "approve". Nothing is in its way: the next worker that asks for work takes it.\n',
  );
});

it("rejects a run, and answers a script with what the control plane said", async () => {
  const cp = await open();
  await waiting(cp, "run_rivers", "Rivers of Europe", "approve");
  const rejected = await cp.cli("reject", "run_rivers", "--note", "Not this subject.", "--json");
  expect(rejected.exitCode).toBe(0);
  expect(parseJson(rejected.stdout)).toMatchObject({ ok: true, runId: "run_rivers", nextStatus: "rejected" });
  const over = await cp.cli("reject", "run_rivers");
  expect(over.exitCode).toBe(1);
  expect(over.stderr).toBe('"Rivers of Europe" (run_rivers) does not wait for a person. operator rejected it at "approve" a moment ago: Not this subject.\n');
});

it("sends a run back with what to change, to the step before the review or a named one", async () => {
  const cp = await open();
  await waiting(cp, "run_rivers", "Rivers of Europe", "approve");
  const silent = await cp.cli("send-back", "run_rivers");
  expect(silent.exitCode).toBe(2);
  expect(silent.stderr).toContain("Say what to change with --note");
  const nowhere = await cp.cli("send-back", "run_rivers", "--note", "Shorter.", "--to", "publish");
  expect(nowhere).toMatchObject({ exitCode: 1, stderr: 'It cannot go back to "publish". It may go back to: write.\n' });
  expect(await cp.cli("send-back", "run_rivers", "--note", "Shorter.", "--to", "write")).toMatchObject({
    exitCode: 0,
    stdout: 'Sent "Rivers of Europe" (run_rivers) back to "write". It goes on when a worker takes it.\n',
  });
  await (await cp.worker()).take().then(async (attempt) => {
    await attempt.step("write");
    await attempt.askFor("approve");
  });
  expect((await cp.cli("send-back", "run_rivers", "--note", "Even shorter.")).stdout).toContain('back to "write"');
});

it("asks which decision is meant when a run waits for several", async () => {
  const cp = await open();
  await waiting(cp, "run_rivers", "Rivers of Europe", "look", "approve");
  const which = await cp.cli("approve", "run_rivers");
  expect(which.exitCode).toBe(1);
  expect(which.stderr).toMatch(/^It waits for several decisions: "\w+" and "\w+"\. Say which one with --review\.\n$/);
  const unknown = await cp.cli("approve", "run_rivers", "--review", "legal");
  expect(unknown.exitCode).toBe(1);
  expect(unknown.stderr).toMatch(/^It does not wait for "legal", but for "\w+" and "\w+"\.\n$/);
  expect((await cp.cli("approve", "run_rivers", "--review", "look")).stdout).toContain("Approved");
});

it("refuses an id that no run has, or that several begin with", async () => {
  const cp = await open();
  await cp.push("run_a1", "One");
  await cp.push("run_a2", "Two");
  expect(await cp.cli("approve", "run_b")).toMatchObject({ exitCode: 1, stderr: 'No run\'s id is or begins with "run_b".\n' });
  const several = await cp.cli("approve", "run_a");
  expect(several.exitCode).toBe(1);
  expect(several.stderr).toBe(['Several runs begin with "run_a". Type more of one of these:', '  run_a2  "Two"  queued', '  run_a1  "One"  queued', ""].join("\n"));
  // A whole id is meant, also when another begins with it.
  await cp.push("run_a", "Whole");
  expect((await cp.cli("cancel", "run_a")).stdout).toContain('Cancelled "Whole" (run_a)');
});

it("says how the command is used when it is typed wrong, and that nothing was done", async () => {
  const cp = await open();
  for (const argv of [["approve"], ["approve", "run_a", "run_b"], ["approve", "run_a", "--nte", "x"], ["review", "run_a"], ["approve", "run_a", "--note"]]) {
    const { exitCode, stderr } = await cp.cli(...argv);
    expect(exitCode).toBe(2);
    expect(stderr).toContain(`Usage: factorify ${argv[0]}`);
  }
  const help = await cp.cli("send-back", "--help");
  expect(help).toMatchObject({ exitCode: 0, stderr: "" });
  expect(help.stdout).toContain("--to <step>");
});

it("cancels a run at once, or once its step has stopped", async () => {
  const cp = await open();
  await cp.push("run_a", "One");
  expect(await cp.cli("cancel", "run_a", "--note", "A mistake.")).toMatchObject({ exitCode: 0, stdout: 'Cancelled "One" (run_a).\n' });
  const over = await cp.cli("cancel", "run_a");
  expect(over).toMatchObject({ exitCode: 1, stderr: '"One" (run_a) is over already. operator cancelled it a moment ago: A mistake.\n' });
  await cp.push("run_b", "Two");
  await (await cp.worker()).take();
  expect(await cp.cli("cancel", "run_b")).toMatchObject({ exitCode: 0, stdout: 'Asked to cancel "Two" (run_b). It ends once its step has stopped.\n' });
  expect(parseJson((await cp.cli("cancel", "run_b", "--json")).stdout)).toMatchObject({ status: "cancel_requested", duplicate: true });
});
