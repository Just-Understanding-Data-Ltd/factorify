/** A reviewer at a review that brings a surface of its own, and with pictures to show what is meant. */
import { SurfaceBridge } from "@factorify/sdk/review";
import { Effect } from "effect";
import { HtmlLocator } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { expect, it, vi } from "vitest";
import { button, inWorkbench, stubControlPlane } from "../../testing";

const underReview = Locator.make("the run under review", (root) => Locator.all(root, Locator.tag("header")).slice(-1));
const frame = Locator.tag("iframe");
const note = HtmlLocator.label("Note");
const attach = HtmlLocator.label("Attach images or videos");
const tides = { id: "tides", title: "Tides", factoryId: "letters" };
const moons = { run: { id: "moons", title: "Moons", factoryId: "letters" }, show: "Dear moon" };

/** Has one address answered by `respond` from now on, for what is asked of it in the way of `method`. */
const answerAt = (path: string, method: "GET" | "POST", respond: () => Response) => {
  const answer = fetch;
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    const asked = new URL(url, "http://workbench").pathname === path && (init?.method ?? "GET") === method;
    // What a test waits for is still noted as sent.
    return asked ? answer(url, init).then(respond) : answer(url, init);
  });
};

const board = { name: "board.html", url: "/v1/artifacts/tides/board.html", mimeType: "text/html", bytes: 64, step: "storyboard", width: null, height: null, seconds: null };
const storyboard = { run: tides, review: { steps: ["storyboard", "render"], sendsBackTo: "render" }, show: { scenes: ["Dawn", "Noon"] }, surface: { file: "board.html" }, files: [board], main: [] };

it("judges a run on the surface its review brings, which fills in the verdict beside it", () => {
  const sent = stubControlPlane([storyboard, moons]);
  answerAt(board.url, "GET", () => new Response('<ol id="scenes"></ol><script>review.onContext(draw)</script>'));
  return inWorkbench("/annotate", (play) =>
    Effect.gen(function* () {
      yield* play.expect(underReview).toHaveText(/Tides.*1 of 2/);
      // The file the run published is the document of a frame that is no part of the workbench.
      yield* play.expect(frame).toHaveAttributes({ sandbox: "allow-scripts", srcdoc: /<ol id="scenes"><\/ol><script>review\.onContext\(draw\)<\/script>/, src: false });
      yield* play.expect(button(/^Approve/)).toExist();

      yield* play.mounted(SurfaceBridge, { type: "setData", data: { tooDark: [2] } });
      yield* play.mounted(SurfaceBridge, { type: "setNote", note: "Scene 2 is too dark" });
      yield* play.mounted(SurfaceBridge, { type: "pickStep", step: "storyboard" });
      yield* play.expect(note).toHaveValue("Scene 2 is too dark");
      yield* play.expect(HtmlLocator.role("combobox", { name: "Goes back to" })).toHaveValue("storyboard");
      // The reviewer pressed R while the surface had the focus.
      yield* play.mounted(SurfaceBridge, { type: "key", key: "r" });
      expect(sent).toEqual([
        { path: "/v1/approvals/appr_tides/resolve", body: JSON.stringify({ decision: "rewind", reviewer: "operator", rewindToStage: "storyboard", note: "Scene 2 is too dark", data: { tooDark: [2] } }) },
      ]);

      // The next review has none, and is on the page it always was.
      yield* play.expect(underReview).toHaveText(/Moons.*1 of 1/);
      yield* play.expect(frame).toBeAbsent();
      yield* play.expect(Locator.text("Dear moon")).toExist();
      yield* play.expect(note).toHaveValue("");
    }),
  );
});

it("shows the run's files in place of a surface that can't be read, and says why", () => {
  stubControlPlane([storyboard]);
  answerAt(board.url, "GET", () => Response.json({ error: "The file has been pruned" }, { status: 404 }));
  return inWorkbench("/annotate", (play) =>
    Effect.gen(function* () {
      yield* play.expect(HtmlLocator.role("alert")).toHaveText("This review's own surface can't be shownboard.html could not be read: The file has been pruned. The run's files are shown in its place.");
      yield* play.expect(frame).toBeAbsent();
      yield* play.expect(button(/^Approve/)).toExist();
    }),
  );
});

it("sends pictures with an answer, which the next answer begins without", () => {
  const sent = stubControlPlane([{ run: tides, review: { steps: ["draft"], sendsBackTo: "draft" }, show: "The moon pulls the sea." }, moons]);
  const hands = new File(["hands"], "hands.png", { type: "image/png" });
  const stored = { artifactId: "art_1", mimeType: "image/png", filename: "hands.png", mediaUrl: "/v1/artifacts/tides/hands.png", bytes: 5, sha256: "sha-hands" };
  answerAt("/v1/runs/tides/attachments", "POST", () => Response.json({ ok: true, attachment: stored }));
  return inWorkbench("/annotate", (play) =>
    Effect.gen(function* () {
      yield* play.change(attach, { files: [hands] });
      yield* play.expect(HtmlLocator.role("img", { name: "hands.png" })).toHaveAttribute("src", "/v1/artifacts/tides/hands.png");
      // A picture says what should change: no note is asked for.
      yield* play.click(button(/^Send back/));
      const attachment = { artifactId: "art_1", name: "hands.png", url: "/v1/artifacts/tides/hands.png", mimeType: "image/png", bytes: 5, sha256: "sha-hands" };
      expect(sent.map(({ path }) => path)).toEqual(["/v1/runs/tides/attachments", "/v1/approvals/appr_tides/resolve"]);
      expect(sent.at(-1)?.body).toBe(JSON.stringify({ decision: "rewind", reviewer: "operator", rewindToStage: "draft", attachments: [attachment] }));

      yield* play.expect(underReview).toHaveText(/Moons.*1 of 1/);
      yield* play.expect(HtmlLocator.role("img", { name: "hands.png" })).toBeAbsent();
      yield* play.click(button(/^Approve/));
      expect(sent.at(-1)).toEqual({ path: "/v1/approvals/appr_moons/resolve", body: JSON.stringify({ decision: "approved", reviewer: "operator" }) });
    }),
  );
});

it("takes a picture off again before the answer, and says why one could not be attached", () => {
  const sent = stubControlPlane([{ run: tides, show: "The moon pulls the sea." }]);
  const hands = new File(["hands"], "hands.png", { type: "image/png" });
  const stored = { artifactId: "art_1", mimeType: "image/png", filename: "hands.png", mediaUrl: "/v1/artifacts/tides/hands.png", bytes: 5, sha256: "sha-hands" };
  let refused = false;
  answerAt("/v1/runs/tides/attachments", "POST", () => (refused ? Response.json({ error: "The file is too large" }, { status: 413 }) : Response.json({ ok: true, attachment: stored })));
  return inWorkbench("/annotate", (play) =>
    Effect.gen(function* () {
      yield* play.change(attach, { files: [hands] });
      yield* play.click(button("Remove hands.png"));
      yield* play.expect(HtmlLocator.role("img", { name: "hands.png" })).toBeAbsent();
      refused = true;
      yield* play.change(attach, { files: [hands] });
      yield* play.expect(Locator.text("The files were not attached")).toExist();
      yield* play.expect(Locator.text("The file is too large")).toExist();
      yield* play.expect(attach).toBeDisabled(false);
      yield* play.click(button(/^Approve/));
      expect(sent.at(-1)).toEqual({ path: "/v1/approvals/appr_tides/resolve", body: JSON.stringify({ decision: "approved", reviewer: "operator" }) });
    }),
  );
});

it("says so when the run has published no file of the name its review gives for a surface", () => {
  stubControlPlane([{ ...storyboard, files: [] }]);
  return inWorkbench("/annotate", (play) =>
    Effect.gen(function* () {
      yield* play.expect(HtmlLocator.role("alert")).toHaveText(/The run has published no file called board\.html\. The run's files are shown in its place\.$/);
      yield* play.expect(frame).toBeAbsent();
      yield* play.expect(button(/^Approve/)).toExist();
    }),
  );
});
