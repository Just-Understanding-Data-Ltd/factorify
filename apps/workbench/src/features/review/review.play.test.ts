/** A reviewer at work, with the workbench as it runs. */
import { reviewProps, type TestReview } from "@factorify/sdk/testing";
import { Effect } from "effect";
import { Router } from "effect/ui";
import { HtmlLocator } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { expect, it, vi } from "vitest";
import { DOUBLE_CLICK } from "../../lib/double-click";
import { WorkbenchRoute } from "../../lib/routes";
import { button, inWorkbench, refuseAt, stubControlPlane } from "../../testing";

const underReview = Locator.make("the run under review", (root) => Locator.all(root, Locator.tag("header")).slice(-1));

it("goes through the runs that wait, each on the page of its factory", () => {
  const sent = stubControlPlane([
    { run: { id: "tides", title: "Tides", factoryId: "example-editorial" }, review: { steps: ["research", "draft"], sendsBackTo: "draft" }, show: "The moon pulls the sea." },
    { run: { id: "moons", title: "Moons", factoryId: "letters" }, show: "Dear moon" },
  ]);
  return inWorkbench("/annotate", (play) =>
    Effect.gen(function* () {
      yield* play.expect(underReview).toHaveText(/Tides.*1 of 2/);
      expect(yield* Router.currentRoute(WorkbenchRoute)).toMatchObject({ _tag: "AnnotateRun", params: { runId: "tides" } });

      yield* play.click(button("4"));
      yield* play.click(button("filler"));
      yield* play.type(HtmlLocator.label("Note"), "Say why the sea bulges twice");
      yield* play.click(button(/^Send back/));
      expect(sent).toEqual([
        {
          path: "/v1/approvals/appr_tides/resolve",
          body: JSON.stringify({ decision: "rewind", reviewer: "operator", rewindToStage: "draft", note: "Say why the sea bulges twice", data: { clarity: 4, faults: ["filler"] } }),
        },
      ]);

      yield* play.expect(underReview).toHaveText(/Moons.*1 of 1/);
      yield* play.expect(Locator.text("Sent back")).toExist();
      yield* play.expect(Locator.text("Clarity")).toBeAbsent();
      yield* play.expect(HtmlLocator.label("Note")).toHaveValue("");
      yield* play.click(button(/^Approve/));
      expect(sent.at(-1)).toEqual({ path: "/v1/approvals/appr_moons/resolve", body: JSON.stringify({ decision: "approved", reviewer: "operator" }) });
    }),
  );
});

it("goes through the runs of the workspace that is chosen, and keeps to it in the address", () => {
  stubControlPlane([
    { run: { id: "tides", title: "Tides", factoryId: "letters", workspaceId: "north" }, show: "The moon pulls the sea." },
    { run: { id: "moons", title: "Moons", factoryId: "letters", workspaceId: "south" }, show: "Dear moon" },
    { run: { id: "stars", title: "Stars", factoryId: "letters" }, show: "Dear stars" },
  ]);
  const workspace = Locator.attr("aria-label", "Workspace");
  const badge = Locator.attr("title", "The workspace it belongs to");
  return inWorkbench("/annotate", (play) =>
    Effect.gen(function* () {
      yield* play.expect(underReview).toHaveText(/Tides.*1 of 3/);
      yield* play.expect(Locator.inside(underReview, badge)).toHaveText("Workspace north");
      yield* play.expect(workspace).toHaveValue("");

      yield* play.change(workspace, "south");
      yield* play.expect(underReview).toHaveText(/Moons.*Workspace south.*1 of 1/);
      yield* play.expect(button("Waiting for you (1)")).toExist();
      expect(yield* Router.currentRoute(WorkbenchRoute)).toMatchObject({ _tag: "AnnotateRun", params: { runId: "moons" }, search: { workspace: "south" } });

      // Nothing else of it waits once this one is decided, whatever waits elsewhere.
      yield* play.click(button(/^Approve/));
      yield* play.expect(button("Waiting for you (0)")).toExist();
      yield* play.expect(workspace).toHaveValue("south");

      yield* play.change(workspace, "");
      yield* play.expect(underReview).toHaveText(/Tides.*1 of 2/);
      expect((yield* Router.currentRoute(WorkbenchRoute)).search).not.toHaveProperty("workspace");
    }),
  );
});

const waiting = [
  { run: { id: "tides", title: "Tides", factoryId: "letters" }, review: { name: "approve", steps: ["research"] }, show: "The moon pulls the sea." },
  { run: { id: "moons", title: "Moons", factoryId: "letters" }, show: "Dear moon" },
];
const note = HtmlLocator.label("Note");

/** What there is to judge of a run from now on. */
const isNow = (review: TestReview) => {
  const answer = fetch;
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
    url.includes(`/v1/runs/${review.run?.id}/review`) ? Promise.resolve(Response.json(reviewProps(review))) : answer(url, init),
  );
};

type Play = Parameters<Parameters<typeof inWorkbench>[1]>[0];
/** Saving the settings of the page has it read again what it shows, as news of the run does. */
const readsAgain = (play: Play) =>
  Effect.gen(function* () {
    yield* play.click(button("Page settings"));
    yield* play.click(button("Save"));
    yield* play.expect(button("Save")).toBeAbsent();
  });

it("can be done with the keyboard, one run after the other", () => {
  const sent = stubControlPlane(waiting);
  return inWorkbench("/annotate", (play) =>
    Effect.gen(function* () {
      yield* play.press("r");
      yield* play.expect(note).toBeFocused();
      yield* play.type(note, "Say why the sea bulges twice");
      yield* play.blur(note);
      yield* play.press("r");
      yield* play.expect(Locator.text("Dear moon")).toExist();
      yield* play.press("g");
      yield* play.expect(Locator.text("Approved")).toExist();
      expect(sent).toEqual([
        { path: "/v1/approvals/appr_tides/resolve", body: JSON.stringify({ decision: "rewind", reviewer: "operator", note: "Say why the sea bulges twice" }) },
        { path: "/v1/approvals/appr_moons/resolve", body: JSON.stringify({ decision: "approved", reviewer: "operator" }) },
      ]);
    }),
  );
});

// The next run has the same buttons in the same place. The second click approved it, and nobody had seen it.
// @spec INV-WF-151
it("takes a double click for one answer", () => {
  const sent = stubControlPlane(waiting);
  return inWorkbench("/annotate", (play) =>
    Effect.gen(function* () {
      const approve = button(/^Approve/);
      yield* play.click(approve);
      yield* play.expect(Locator.text("The moon pulls the sea.")).toExist();
      yield* play.expect(approve).toBeDisabled();
      yield* Effect.sleep(DOUBLE_CLICK);
      yield* play.expect(Locator.text("Dear moon")).toExist();
      expect(sent.map(({ path }) => path)).toEqual(["/v1/approvals/appr_tides/resolve"]);
    }),
    DOUBLE_CLICK,
  );
});

// The news of the answer comes before the answer is reported: the buttons went, and it said that the run was still being made.
it("leaves the page as it is until the answer is reported", () => {
  stubControlPlane(waiting);
  return inWorkbench("/annotate", (play) =>
    Effect.gen(function* () {
      yield* play.click(button(/^Approve/));
      yield* readsAgain(play);
      yield* play.expect(Locator.text("The moon pulls the sea.")).toExist();
      yield* play.expect(button(/^Approve/)).toBeDisabled();
      yield* play.expect(Locator.text("This run is still being made")).toBeAbsent();
      yield* play.expect(Locator.text("This review no longer waits")).toBeAbsent();
    }),
    "1 minute",
  );
});

// The notice went, and "Send back" came, until the answer was saved. All below it moved up under the pointer.
// @spec INV-WF-151
it("leaves the page as it is while a run that somebody else has let end is judged", () => {
  const run = { id: "tides", title: "Tides", factoryId: "letters" };
  stubControlPlane(waiting);
  return inWorkbench("/annotate/tides", (play) =>
    Effect.gen(function* () {
      yield* play.expect(button(/^Send back/)).toExist();
      isNow({ run: { ...run, status: "passed", ended: true }, review: null, show: "The moon pulls the sea." });
      const answer = fetch;
      vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
        url.includes("/v1/annotations") ? Promise.resolve(Response.json({ ok: true, id: "ann_1", createdAt: "2026-12-24T09:00:00.000Z" })) : answer(url, init),
      );
      yield* readsAgain(play);
      yield* play.click(button(/^Approve/));
      yield* play.expect(button(/^Approve/)).toBeDisabled();
      yield* play.expect(button(/^Send back/)).toBeAbsent();
      yield* play.expect(Locator.text("This review no longer waits")).toExist();
    }),
    "1 minute",
  );
});

// It once said that the run was still being made, below a note that nobody was going to read.
it("says that somebody else was first, and keeps what the reviewer wrote", () => {
  stubControlPlane(waiting);
  refuseAt("/v1/approvals/appr_tides/resolve", "Somebody has answered already");
  return inWorkbench("/annotate", (play) =>
    Effect.gen(function* () {
      yield* play.type(note, "Too long");
      yield* play.click(button(/^Approve/));
      yield* play.expect(Locator.text("Somebody has answered already")).toExist();
      yield* play.expect(Locator.text("This review no longer waits")).toExist();
      yield* play.expect(note).toHaveValue("Too long");
      yield* play.click(button(/^Skip/));
      yield* play.expect(Locator.text("Dear moon")).toExist();
      yield* play.expect(Locator.text("This review no longer waits")).toBeAbsent();
    }),
  );
});

// The new version stood there under the old note, and Approve counted for it.
it("shows a run that was made again meanwhile only once the reviewer asks for it, with what they wrote", () => {
  stubControlPlane(waiting);
  return inWorkbench("/annotate/tides", (play) =>
    Effect.gen(function* () {
      yield* play.type(note, "Too long");
      const sent = stubControlPlane([{ run: { id: "tides", title: "Tides", factoryId: "letters" }, review: { name: "approve", approvalId: "appr_tides_2" }, show: "The sea bulges twice." }]);
      yield* readsAgain(play);
      yield* play.expect(Locator.text("This work was made again since you opened it")).toExist();
      yield* play.expect(Locator.text("The moon pulls the sea.")).toExist();
      yield* play.click(button(/^Approve/));
      yield* play.expect(Locator.text("Look at the new version first")).toExist();
      expect(sent.filter(({ path }) => path.startsWith("/v1/approvals"))).toEqual([]);

      yield* play.click(button("Show the new version"));
      yield* play.expect(Locator.text("The sea bulges twice.")).toExist();
      yield* play.expect(HtmlLocator.role("heading", { name: "Tides" })).toBeFocused();
      yield* play.expect(note).toHaveValue("Too long");
      yield* play.click(button(/^Reject/));
      expect(sent.at(-1)).toEqual({ path: "/v1/approvals/appr_tides_2/resolve", body: JSON.stringify({ decision: "rejected", reviewer: "operator", note: "Too long" }) });
    }),
  );
});

// A run that was sent back no longer names the page of its review. The standard one took its place, and all that was filled in was gone.
// @spec INV-WF-150
// @spec INV-WF-152
it("keeps the page and what was filled in on it when somebody else sends the run back", () => {
  const run = { id: "tides", title: "Tides", factoryId: "letters" };
  stubControlPlane([{ run, page: "example-editorial", show: "The moon pulls the sea." }]);
  return inWorkbench("/annotate/tides", (play) =>
    Effect.gen(function* () {
      yield* play.click(button("4"));
      yield* play.type(note, "Too long");
      const field = play.root.get(note);
      isNow({ run: { ...run, status: "queued" }, review: null });
      yield* readsAgain(play);
      yield* play.expect(Locator.text("This review no longer waits")).toExist();
      yield* play.expect(Locator.text("The moon pulls the sea.")).toExist();
      yield* play.expect(note).toHaveValue("Too long");
      // Another field in its place would not have the focus, and an "n" in the rest of the note would go on to the next run.
      expect(play.root.get(note) === field).toBe(true);
      yield* play.expect(button("4")).toHaveAttribute("aria-pressed", "true");
      yield* play.expect(button(/^Approve/)).toBeAbsent();
      yield* play.click(button("Show the run as it is now"));
      yield* play.expect(Locator.text("The moon pulls the sea.")).toBeAbsent();
      yield* play.expect(Locator.text("This review no longer waits")).toBeAbsent();
    }),
  );
});

// It has no review to go by. The new version took the place of the old one under the note, and Approve answered its review.
// @spec INV-WF-150
it("keeps a run that had ended as the reviewer opened it when it is made again", () => {
  const run = { id: "tides", title: "Tides", factoryId: "letters" };
  const ended = { run: { ...run, status: "failed", ended: true }, review: null };
  const sent = stubControlPlane([{ run }]);
  isNow({ ...ended, show: "The moon pulls the sea." });
  return inWorkbench("/annotate/tides?queue=unjudged", (play) =>
    Effect.gen(function* () {
      yield* play.type(note, "Too long");
      const again = "The sea bulges twice.";
      for (const now of [{ run: { ...run, status: "queued" }, review: null }, { run, review: { approvalId: "appr_2" }, show: again }, { ...ended, show: again }]) {
        isNow(now);
        yield* readsAgain(play);
        yield* play.expect(Locator.text("This work was made again since you opened it")).toExist();
        yield* play.expect(Locator.text("The moon pulls the sea.")).toExist();
        yield* "show" in now ? play.click(button(/^Approve/)) : play.expect(button(/^Approve/)).toBeAbsent();
      }
      expect(sent.map(({ path }) => path).filter((path) => !path.endsWith("/review-settings"))).toEqual([]);
      yield* play.click(button("Show the new version"));
      yield* play.expect(Locator.text(again)).toExist();
      yield* play.expect(note).toHaveValue("Too long");
      yield* play.click(button(/^Reject/));
      expect(sent.at(-1)?.path).toBe("/v1/annotations");
    }),
  );
});

// Whoever saves the settings of the factory may be somebody else. The page went, with all that was filled in on it.
// @spec INV-WF-150
it("keeps the page that the reviewer writes on when the factory shows one or two at a time from now on", () => {
  const tides = (id: string, mode: "single" | "blind-comparison") => ({ run: { id, title: "Tides", factoryId: "letters" }, show: `This is ${id}`, settings: { mode } });
  stubControlPlane([tides("warm", "single"), tides("cold", "single")]);
  return inWorkbench("/annotate/warm", (play) =>
    Effect.gen(function* () {
      yield* play.type(note, "Too long");
      stubControlPlane([tides("warm", "blind-comparison"), tides("cold", "blind-comparison")]);
      yield* readsAgain(play);
      yield* play.expect(Locator.text("Another of this title is there now")).toExist();
      yield* play.expect(note).toHaveValue("Too long");
      yield* play.click(button(/^Skip/));
      yield* play.type(HtmlLocator.label("Note on B"), "Says it backwards");
      stubControlPlane([tides("warm", "single"), tides("cold", "single")]);
      yield* readsAgain(play);
      yield* play.expect(HtmlLocator.label("Note on B")).toHaveValue("Says it backwards");
      yield* play.click(button("Show one at a time"));
      yield* play.expect(Locator.text("This is cold")).toExist();
    }),
  );
});

// The notice says so, and once took the place of the page with all that was in it.
it("keeps what the reviewer wrote when the run can't be read again", () => {
  const sent = stubControlPlane(waiting);
  return inWorkbench("/annotate", (play) =>
    Effect.gen(function* () {
      yield* play.type(note, "Too long");
      const field = play.root.get(note);
      refuseAt("/v1/runs/tides/review", "Restarting");
      yield* play.click(button("Page settings"));
      yield* play.click(button("Save"));
      yield* play.expect(Locator.text("This may be out of date")).toExist();
      yield* play.expect(note).toHaveValue("Too long");
      // Another field in its place would not have the focus, and the next letter of the note would then be a verdict.
      expect(play.root.get(note) === field).toBe(true);
      yield* play.press("b");
      yield* play.expect(Locator.text("Rejected")).toExist();
      expect(sent.at(-1)).toEqual({ path: "/v1/approvals/appr_tides/resolve", body: JSON.stringify({ decision: "rejected", reviewer: "operator", note: "Too long" }) });
    }),
  );
});

// It stood first in the list each time that the list was opened, so nobody got to the runs behind it.
it("goes on past a run that can't be shown", () => {
  stubControlPlane(waiting);
  refuseAt("/v1/runs/tides/review", "Its files are gone");
  return inWorkbench("/annotate", (play) =>
    Effect.gen(function* () {
      yield* play.expect(Locator.text("Its files are gone")).toExist();
      yield* play.click(button("Go on to the next run"));
      yield* play.expect(Locator.text("Dear moon")).toExist();
    }),
  );
});

it("stays with the run and confirms the answer when the list was opened anew", () => {
  stubControlPlane([{ run: { id: "tides", title: "Tides", factoryId: "letters" } }]);
  return inWorkbench("/annotate/tides", (play) =>
    Effect.gen(function* () {
      yield* play.click(HtmlLocator.role("link", { name: "Review" }));
      expect(yield* Router.currentRoute(WorkbenchRoute)).toMatchObject({ _tag: "AnnotateRun", params: { runId: "tides" } });
      yield* play.click(button(/^Approve/));
      yield* play.expect(Locator.text("Approved")).toExist();
      yield* play.expect(underReview).toHaveText(/Tides/);
      yield* play.expect(HtmlLocator.role("heading", { name: "Tides" })).toBeFocused();
    }),
  );
});

it("keeps what a reviewer has filled in while the settings of the page are saved", () => {
  stubControlPlane([{ run: { id: "tides", title: "Tides", factoryId: "example-editorial" } }]);
  return inWorkbench("/annotate/tides", (play) =>
    Effect.gen(function* () {
      yield* play.click(button("4"));
      yield* play.type(HtmlLocator.label("Note"), "Half a thought");
      yield* play.click(button("Page settings"));
      yield* play.click(button("Save"));
      yield* play.expect(Locator.text("Page settings saved")).toExist();
      yield* play.expect(button("Save")).toBeAbsent();
      yield* play.expect(HtmlLocator.label("Note")).toHaveValue("Half a thought");
      yield* play.expect(button("4")).toHaveAttribute("aria-pressed", "true");
    }),
  );
});

it("compares two results of one title without saying which is which, and goes on once both are decided", () => {
  const settings = { mode: "blind-comparison" } as const;
  const sent = stubControlPlane([
    { run: { id: "warm", title: "Tides", factoryId: "letters" }, show: "The moon pulls the sea.", settings },
    { run: { id: "cold", title: "Tides", factoryId: "letters" }, show: "The sea is pulled.", settings },
    { run: { id: "moons", title: "Moons", factoryId: "letters" }, show: "Dear moon", settings },
  ]);
  const secret = [Locator.text("the settings of warm"), Locator.text("the settings of cold")];
  return inWorkbench("/annotate", (play) =>
    Effect.gen(function* () {
      yield* play.expect(HtmlLocator.role("region", { name: "A" })).toHaveText(/The moon pulls the sea\./);
      yield* play.expect(HtmlLocator.role("region", { name: "B" })).toHaveText(/The sea is pulled\./);
      for (const which of secret) yield* play.expect(which).toBeAbsent();

      yield* play.type(HtmlLocator.label("Note on B"), "Says it backwards");
      yield* play.click(button(/^A/));
      for (const which of secret) yield* play.expect(which).toExist();
      yield* play.expect(underReview).toHaveText(/Tides/);
      yield* play.expect(HtmlLocator.role("group", { name: "The two results" })).toBeFocused();

      yield* play.click(button("Approve A and reject B"));
      yield* play.expect(underReview).toHaveText(/Moons.*1 of 1/);
      yield* play.expect(Locator.text("Dear moon")).toExist();
      expect(sent).toEqual([
        { path: "/v1/comparisons", body: JSON.stringify({ runId: "warm", withRunId: "cold" }) },
        { path: "/v1/comparisons/cmp_1/answer", body: JSON.stringify({ better: "a", b: { note: "Says it backwards" }, reviewer: "operator" }) },
        { path: "/v1/approvals/appr_warm/resolve", body: JSON.stringify({ decision: "approved", reviewer: "operator" }) },
        { path: "/v1/approvals/appr_cold/resolve", body: JSON.stringify({ decision: "rejected", reviewer: "operator" }) },
      ]);
    }),
  );
});

// Below the answer comes a button that approves one and rejects the other. The second click could land on it.
// @spec INV-WF-151
it("takes a double click on the better one for one answer", () => {
  const settings = { mode: "blind-comparison" } as const;
  const sent = stubControlPlane([
    { run: { id: "warm", title: "Tides", factoryId: "letters" }, show: "The moon pulls the sea.", settings },
    { run: { id: "cold", title: "Tides", factoryId: "letters" }, show: "The sea is pulled.", settings },
  ]);
  return inWorkbench("/annotate", (play) =>
    Effect.gen(function* () {
      yield* play.click(button(/^A/));
      yield* play.expect(button(/^A/)).toBeDisabled();
      yield* play.expect(button("Approve A and reject B")).toBeAbsent();
      yield* Effect.sleep(DOUBLE_CLICK);
      yield* play.expect(button("Approve A and reject B")).toExist();
      expect(sent.map(({ path }) => path)).toEqual(["/v1/comparisons", "/v1/comparisons/cmp_1/answer"]);
    }),
    DOUBLE_CLICK,
  );
});

it("keeps what was written of each of two that are compared when one was made again, and compares them as they are now", () => {
  const settings = { mode: "blind-comparison" } as const;
  const tides = (id: string, show: string) => ({ run: { id, title: "Tides", factoryId: "letters" }, show, settings });
  stubControlPlane([tides("warm", "The moon pulls the sea."), tides("cold", "The sea is pulled.")]);
  return inWorkbench("/annotate/warm", (play) =>
    Effect.gen(function* () {
      yield* play.type(HtmlLocator.label("Note on B"), "Says it backwards");
      const sent = stubControlPlane([tides("warm", "The moon pulls the sea."), tides("cold", "The sea bulges twice.")], "cmp_2");
      refuseAt("/v1/comparisons/cmp_1", "One of these two has gone on");
      yield* play.click(button("Page settings"));
      yield* play.click(button("Save"));
      yield* play.expect(Locator.text("One of these two was made again since you opened them")).toExist();
      yield* play.expect(Locator.text("The sea is pulled.")).toExist();
      yield* play.click(button(/^A/));
      yield* play.expect(Locator.text("Look at the new version first")).toExist();

      yield* play.click(button("Show the new version"));
      yield* play.expect(Locator.text("The sea bulges twice.")).toExist();
      yield* play.expect(button("Show the new version")).toBeAbsent();
      yield* play.expect(HtmlLocator.label("Note on B")).toHaveValue("Says it backwards");
      yield* play.click(button(/^A/));
      expect(sent.at(-1)).toEqual({ path: "/v1/comparisons/cmp_2/answer", body: JSON.stringify({ better: "a", b: { note: "Says it backwards" }, reviewer: "operator" }) });
    }),
  );
});

// With "Later" for both, they came back after each comparison that was decided.
it("comes back to two that were left for later only after all the others", () => {
  const settings = { mode: "blind-comparison" } as const;
  const one = (id: string, title: string) => ({ run: { id, title, factoryId: "letters" }, show: `This is ${id}`, settings });
  // The stub puts only the first two of one title next to each other.
  stubControlPlane([one("moon-1", "Moons"), one("tide-1", "Tides"), one("tide-2", "Tides"), one("suns", "Suns"), one("stars", "Stars")]);
  return inWorkbench("/annotate", (play) =>
    Effect.gen(function* () {
      yield* play.expect(underReview).toHaveText(/Moons.*1 of 5/);
      yield* play.click(button(/^Skip/));
      yield* play.expect(underReview).toHaveText(/Tides.*2 of 5/);
      yield* play.click(button(/^A/));
      yield* play.click(button("Approve A and reject B"));
      yield* play.expect(underReview).toHaveText(/Suns.*2 of 3/);
      yield* play.click(button(/^Approve/));
      yield* play.expect(underReview).toHaveText(/Stars.*2 of 2/);
      yield* play.click(button(/^Approve/));
      yield* play.expect(underReview).toHaveText(/Moons.*1 of 1/);
    }),
  );
});
