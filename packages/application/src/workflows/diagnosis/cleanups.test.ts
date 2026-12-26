/** What the diagnosis of the whole system says of the disks of the machines that can clean themselves up. */
import { expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { SystemDiagnosisSchema } from "../../platform/schemas-diagnosis";
import { execute } from "../../platform/testing";
import { builder, carryOut, HOUR, MINUTE, REMOVED_THREE, settings, sweep } from "../cleanups/testing";
import { later, reopen, t, useWorkflowTest } from "../run-workflow/testing";

useWorkflowTest();

/** What it says of disks and their clean-ups. */
const disks = () =>
  execute(t.deps, "admin.diagnose", {}).pipe(
    Effect.map(({ output }) =>
      Schema.decodeUnknownSync(SystemDiagnosisSchema)(output)
        .checks.filter(({ code }) => code === "disk_space" || code === "cleanup_failed")
        .map(({ code, text, todo }) => ({ code, text, ...(todo === undefined ? {} : { todo }) })),
    ),
  );

// @spec INV-CLEAN-019
it.effect("warns of a disk on which space is low, and says when it was last cleaned up and what that freed", () => Effect.gen(function* () {
  expect(yield* disks()).toEqual([]);
  yield* builder(20);
  expect(yield* disks()).toEqual([
    {
      code: "disk_space",
      text: "builder has 20 GB free of 1000 GB: space is low below 50 GB or 10%. No clean-up of it has ended yet.",
      todo: "A clean-up starts by itself. To start one now: pnpm factorify cp cleanups.start --host builder --kind disk --apply true",
    },
  ]);
  yield* sweep();
  yield* carryOut();
  yield* sweep();
  yield* builder(523.04);
  later(MINUTE);
  expect(yield* disks()).toEqual([{ code: "disk_space", text: "builder has 523 GB free of 1000 GB. Its last clean-up ended 1 minute ago, and removed 3 places (3.0 GB)." }]);
}));

// @spec INV-CLEAN-019
it.effect("says what to do of low space that clean-ups do not help", () => Effect.gen(function* () {
  yield* reopen(settings({ remove: "never" }));
  yield* builder(20);
  expect(yield* disks()).toMatchObject([{ code: "disk_space", todo: 'Nothing is removed while remove = "never" under [cleanup]. See what could go: pnpm factorify cp cleanups.start --host builder --kind disk' }]);

  yield* reopen(settings({ remove: "when_asked" }));
  yield* builder(20);
  expect(yield* disks()).toMatchObject([
    {
      code: "disk_space",
      todo: 'Clean-ups that start by themselves only plan while remove = "when_asked" under [cleanup]. To remove what may go now: pnpm factorify cp cleanups.start --host builder --kind disk --apply true',
    },
  ]);

  yield* reopen(settings({ lowSpacePasses: 1 }));
  yield* builder(20);
  yield* sweep();
  yield* carryOut();
  yield* sweep();
  expect(yield* disks()).toMatchObject([
    { code: "disk_space", todo: "1 clean-up in a row freed too little, so the next waits for its time. Free space by hand, or add a folder whose contents may go to [[cleanup_paths]]" },
  ]);
}));

// @spec INV-CLEAN-019
it.effect("says when the last clean-up removed nothing, and when none has ended for too long", () => Effect.gen(function* () {
  yield* builder(500);
  yield* sweep();
  const message = "Which files are open cannot be told on this machine";
  const runId = yield* carryOut({ ...REMOVED_THREE, removed: { count: 0, bytes: 0 }, refused: { code: "open_files_unknown", message } });
  yield* sweep();
  expect(yield* disks()).toEqual([
    { code: "cleanup_failed", text: `The last clean-up of builder removed nothing: ${message}.`, todo: `See what it planned: pnpm factorify cp runs.entries --runId ${runId}` },
  ]);

  yield* reopen();
  yield* builder(500);
  yield* sweep();
  yield* carryOut();
  yield* sweep();
  later(13 * HOUR);
  expect(yield* disks()).toEqual([{ code: "disk_space", text: "builder has 500 GB free of 1000 GB. Its last clean-up ended 13 hours ago, and removed 3 places (3.0 GB)." }]);
  later(MINUTE);
  expect(yield* disks()).toMatchObject([{ code: "disk_space", todo: "Its disk should be cleaned up every 6 hours. See whether a clean-up waits: pnpm factorify cp cleanups.get" }]);
}));
