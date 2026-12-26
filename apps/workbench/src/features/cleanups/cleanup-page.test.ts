import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { beforeEach, describe, it, vi } from "vitest";
import { toast, ToastProvider } from "../../components/ui/sonner";
import { WorkbenchApiError } from "../../lib/errors";
import { refresh } from "../../lib/queries";
import { openRun } from "../../lib/routes";
import type { CleanupStanding } from "../../lib/types";
import { anyAnswer, button, link } from "../../testing";
import { busy } from "../../testing/fixtures";
import { CleanupPage } from "./cleanup-page";
import { SetCleanupSettingsCommand, StartCleanupCommand } from "./queries";

type Machine = CleanupStanding["machines"][number];
type Ended = NonNullable<Machine["lastDisk"]>;

const { text } = Locator;
const words = (part: string) => text(part, { exact: false });
const { label, role } = HtmlLocator;
const GB = 1024 ** 3;
const CLOCK = "workbench/CleanupClock";
const NOW = { _tag: "Ticked" as const, now: Date.parse("2026-12-23T12:00:00Z") };
beforeEach(() => void vi.stubEnv("TZ", "UTC"));

const SETTINGS: CleanupStanding["settings"] = {
  remove: "always",
  everyHours: 6,
  minFreeGb: 50,
  minFreePct: 10,
  targetFreeGb: 100,
  targetFreePct: 20,
  runFoldersUnchangedDays: 7,
  runFoldersUnchangedDaysWhenLow: 1,
  worktreesEveryHours: 24,
  lowSpaceEveryMinutes: 60,
  lowSpacePasses: 20,
  planMinutes: 15,
  entriesPerPlace: 1_000_000,
};

const ended = (over: Partial<Ended> = {}): Ended => ({
  runId: "run_disk_1",
  at: "2026-12-23T09:00:00Z",
  host: "builder",
  trigger: "schedule",
  status: "passed",
  applied: true,
  plannedCount: 4,
  plannedBytes: 4 * GB,
  removedCount: 3,
  removedBytes: 3 * GB,
  failed: 0,
  refused: null,
  why: null,
  freeBytesBefore: 520 * GB,
  freeBytesAfter: 523 * GB,
  kept: "recent 2",
  firstLook: "",
  firstLookOwed: "",
  looked: "",
  ...over,
});

const machine = (over: Partial<Machine> = {}): Machine => ({ host: "builder", freeGb: 523, totalGb: 1000, isLow: false, underWay: null, lastDisk: ended(), lastWorktrees: null, ...over });

const STANDING: CleanupStanding = { settings: SETTINGS, paths: [], worktrees: [], machines: [machine()] };
const page = (standing: Partial<CleanupStanding> = {}) => HtmlScene.start(CleanupPage, {}).loaded("standing", { ...STANDING, ...standing }).subscription(CLOCK, NOW);
/** The row of a machine. */
const of = (host: string) => Locator.make(`the row of ${host}`, (root) => Locator.all(root, Locator.attr("data-host", host)));

describe("the machines", () => {
  it("each say what their disk has free and what their last clean-ups came to", () => {
    const planned = ended({ runId: "run_trees_1", applied: false, plannedCount: 2, plannedBytes: 0.5 * GB, removedCount: 0, removedBytes: 0 });
    page({ machines: [machine({ lastWorktrees: planned }), machine({ host: "render", freeGb: 20, isLow: true, lastDisk: null }), machine({ host: "old", freeGb: null, totalGb: null, lastDisk: null })] })
      .expect(of("builder")).toHaveText(/523 GB free of 1000 GB\.\s*Its last clean-up of the disk ended 3 hours ago, and removed 3 places \(3\.0 GB\)\.\s*Its last clean-up of worktrees ended 3 hours ago, and only planned: 2 places \(0\.5 GB\) could go\./)
      .expect(of("render")).toHaveText(/Space is low\s*20 GB free of 1000 GB\.\s*No clean-up of the disk has ended yet\./)
      .expect(of("old")).toHaveText(/Its worker could not measure its disk\./);
  });

  it("say why the last clean-up removed nothing, if it did not", () => {
    page({ machines: [machine({ lastDisk: ended({ removedCount: 0, removedBytes: 0, why: "A place could not be checked." }) })] })
      .expect(of("builder")).toHaveText(/and removed 0 places \(0\.0 GB\)\.\s*A place could not be checked\./);
  });

  it("can each be planned for, which opens the run that shows what would go", () => {
    page()
      .click(button("Plan a clean-up of builder"))
      .expectHas(StartCleanupCommand.make({ host: "builder", kind: "disk" }).pipe(anyAnswer))
      .resolve(StartCleanupCommand, { runId: "run_disk_2", host: "builder", kind: "disk", apply: false, notice: null })
      .expectHas(openRun("run_disk_2"));
  });

  it("lead to the clean-up that is under way instead", () => {
    page({ machines: [machine({ underWay: { runId: "run_disk_3", kind: "disk" } })] })
      .expect(of("builder")).toHaveText(/A clean-up of its disk is under way\./)
      .expect(button("Plan a clean-up of builder")).toBeDisabled(true)
      .expect(link("See it")).toHaveAttribute("href", "/workflows/run_disk_3");
  });

  it("say why a plan could not be asked for", () => {
    page().click(button("Plan a clean-up of builder")).fail(StartCleanupCommand, busy).expect(of("builder")).toHaveText(/Busy/);
  });

  it("say how one is made ready, while there is none", () => {
    page({ machines: [] }).expect(words("No machine can be cleaned up yet")).toExist();
  });

  it("can be read again", () => {
    page().click(button("Refresh")).expectHas(refresh("cleanups"));
  });
});

describe("the settings of [cleanup]", () => {
  const save = button("Save");
  const set = (change: Parameters<typeof SetCleanupSettingsCommand.make>[0]) => SetCleanupSettingsCommand.make(change).pipe(anyAnswer);

  it("show what config.toml has, and save only what was changed", () => {
    page()
      .expect(label("Hours between clean-ups")).toHaveValue("6")
      .expect(save).toBeDisabled(true)
      .type(label("Hours between clean-ups"), "12")
      .change(label("When clean-ups remove"), "never")
      .click(save)
      .expectHas(set({ remove: "never", everyHours: 12 }))
      .resolve(SetCleanupSettingsCommand, { ...SETTINGS, remove: "never", everyHours: 12 })
      .loaded("standing", { ...STANDING, settings: { ...SETTINGS, remove: "never", everyHours: 12 } })
      .sent(ToastProvider, toast.success({ id: "cleanup-settings", title: "Clean-up settings saved", description: "They count from the next clean-up on" }))
      .expect(label("Hours between clean-ups")).toHaveValue("12")
      .expect(save).toBeDisabled(true);
  });

  it("are not sent while a number is not one", () => {
    page()
      .type(label("Low space below, in GB"), "fifty")
      .expect(role("alert")).toHaveText("Give low space below, in GB, as a number.")
      .expect(save).toBeDisabled(true);
  });

  it("say why config.toml would not take them", () => {
    const refused = new WorkbenchApiError({ status: 400, message: "cleanup.every_hours cannot be 500, so 168 is used.", path: "/v1/cleanups/settings" });
    page()
      .type(label("Hours between clean-ups"), "500")
      .click(save)
      .fail(SetCleanupSettingsCommand, refused)
      .expect(role("alert")).toHaveText("Not saved: cleanup.every_hours cannot be 500, so 168 is used.")
      .expect(label("Hours between clean-ups")).toHaveValue("500");
  });
});

describe("the folders and repositories", () => {
  it("are listed with what holds for them", () => {
    page({
      paths: [{ name: "render scratch", root: "~/renders/tmp", hosts: ["builder"], unitDepth: 1, names: ["job-*"], unchangedDays: 3, unchangedDaysWhenLow: 1, keepMarkers: [] }],
      worktrees: [{ repo: "~/src/app", hosts: ["*"], remote: "origin", defaultBranch: "", mergedBy: ["tip", "content"], fetch: false, minAgeHours: 24, unchangedDays: 3, ignoredMayGo: [], inside: [] }],
    })
      .expect(text("render scratch")).toExist()
      .expect(text("What ~/renders/tmp holds goes once nothing in it changed for 3 days, or 1 day while space is low. On builder.")).toExist()
      .expect(text("Its merged worktrees go once git agrees, when nothing in them changed for 3 days. On every machine.")).toExist();
  });

  it("say where they are added, while there are none", () => {
    page().expect(words("None yet. Add them to config.toml")).toExist();
  });
});
