import type { ReviewFile, RunEntry } from "@factorify/sdk/protocol";
import { reviewProps } from "@factorify/sdk/testing";
import type { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { entry, paused, runRow, workflowRunData } from "../../testing/fixtures";
import { describeWaits, judgedIn, reviewWords } from "./run-waiting";

const file = (name: string, mimeType = "video/mp4") => ({ uri: `file:///media/run_1/attempt-1/${name}`, sha256: "0", mimeType, bytes: 1 });
const review = (show?: Schema.Json) => entry("cut", 3, null, { kind: "review", status: "waiting", ...(show === undefined ? {} : { show }) });

describe("what a run waits for", () => {
  const waits = (entries: ReadonlyArray<RunEntry>, over: Parameters<typeof workflowRunData>[1] = { run: { status: "waiting-human-review" } }) => describeWaits(workflowRunData(entries, over));
  const cover = entry("cover", 6, null, { kind: "review", status: "waiting" });
  const reply = entry("reply", 5, null, { kind: "signal", status: "waiting" });

  it("is every review by itself, and apart from those whatever else makes it go on", () => {
    const timer = entry("cooldown", 4, null, { kind: "timer", status: "waiting", wakeAt: "2026-12-21T10:30:00Z" });
    const { reviews, others: [cooldown, ...rest], obstacles } = waits([entry("draft", 1, 2), review(), timer, reply, cover]);
    expect(reviews.map(({ name }) => name)).toEqual(["cut", "cover"]);
    expect(cooldown?.title).toMatch(/^The timer "cooldown", until \w+ .*\d+:30:00/);
    expect(cooldown?.text).toBe("The run goes on by itself then.");
    expect(rest).toEqual([{ title: 'The signal "reply"', text: "The run goes on once somebody sends it.", signal: "reply" }]);
    expect(obstacles).toEqual([]);
  });

  // One answer closes the reviews beside it, and the workflow asks for those anew once a worker has the run (INV-DUR-017).
  it("is no review that can't be answered now, and of a queued run a worker, who has it ask again", () => {
    const answered = entry("cut", 3, 7, { kind: "review" });
    const again = { title: "A worker to take it up again", text: "Then it asks for the reviews that it still needs." };
    expect(waits([answered, cover], { run: { status: "queued" } })).toEqual({ reviews: [], others: [again], obstacles: [] });
    expect(waits([answered], { run: { status: "queued" } }).others).toEqual([]);
    expect(waits([answered, cover], { run: { status: "running" } })).toEqual({ reviews: [], others: [], obstacles: [] });
    const both = workflowRunData([review(), cover], { run: { status: "waiting-human-review" } });
    const wentOnWithoutOne = { ...both, pendingApprovals: both.pendingApprovals.filter(({ gate_id: name }) => name === "cover") };
    expect(describeWaits(wentOnWithoutOne)).toEqual({ reviews: [cover], others: [], obstacles: [] });
  });

  it("names a child run by its title, or as its workflow calls it", () => {
    const clip = entry("clip", 1, null, { kind: "child", status: "waiting", childRunId: "run_2" });
    const text = "This run goes on once that one has ended.";
    expect(waits([clip]).others).toEqual([{ title: 'The child run "clip"', text, childRunId: "run_2" }]);
    const child = { ...runRow({ id: "run_2", title: "Tides at night" }), children: [] };
    expect(describeWaits({ ...workflowRunData([clip]), childrenTree: [child] }).others).toEqual([{ title: 'The child run "Tides at night"', text, childRunId: "run_2" }]);
  });

  it("says what keeps a queued run from starting, what to do about it, and the command for that by itself", () => {
    const findings = [
      paused,
      { code: "daily_cap", text: "Today's spend cap is reached: $5.00 of $5.00. Nothing starts before midnight UTC.", todo: "To go on today, raise it in config.toml." },
      { code: "queued_behind", text: "2 runs are ahead of it." },
    ];
    expect(waits([], { run: { status: "queued" }, findings }).obstacles).toEqual([
      { title: 'Its queue "default" is paused.', text: "Resume it:", command: "pnpm factorify cp queues.resume --queueId default" },
      { title: "Today's spend cap is reached: $5.00 of $5.00.", text: "Nothing starts before midnight UTC. To go on today, raise it in config.toml." },
      { title: "2 runs are ahead of it.", text: "" },
    ]);
  });

  it("says nothing of a queued run that the next worker takes", () => {
    const findings = [{ code: "next_in_line", text: "Nothing is in its way: the next worker that asks for work takes it." }];
    expect(waits([], { run: { status: "queued" }, findings }).obstacles).toEqual([]);
  });

  it("is still there while the run does something else, and nothing once it is over", () => {
    expect(waits([reply], { run: { status: "running" } }).others).toHaveLength(1);
    for (const status of ["passed", "failed", "cancelled"]) expect(waits([review(), reply], { run: { status } }), status).toEqual({ reviews: [], others: [], obstacles: [] });
  });
});

describe("a review that waits", () => {
  const picture = file("cover.png", "image/png");

  const since = / has waited for you since \w+ .*\d+:00:03/;

  it.each<[string, Schema.Json]>([
    ["Your review of the film", file("cut.mp4")],
    ["Your review of 2 films", { before: file("a.mp4"), after: [file("b.mp4")] }],
    ["Your review of the picture", { ask: "Is it warm?", cover: picture }],
    ["Your review of the sound", file("voice.mp3", "audio/mpeg")],
    ["Your review of the file", file("cut.srt", "application/x-subrip")],
    ["Your review of the file", "file:///media/run_1/attempt-1/cut.mp4"],
    ["Your review of 2 files", [file("cut.mp4"), picture]],
    ["Your review of the text", "The moon pulls the sea."],
  ])("is called %s by what it shows, and says what its workflow calls it", (title, show) => {
    const words = reviewWords(review(show));
    expect(words.title).toBe(title);
    expect(words.text).toMatch(since);
    expect(words.text).toMatch(/^"cut" has/);
  });

  it("has the name that its workflow gives it, where no better word is known", () => {
    for (const show of [undefined, { ask: "Is it warm?" }, 3, "https://example.com/preview"]) {
      const words = reviewWords(review(show));
      expect(words.title).toBe("Your review: cut");
      expect(words.text).toMatch(/^It has waited/);
    }
  });
});

describe("what a review asks to have judged", () => {
  const published = (name: string, mimeType = "video/mp4"): ReviewFile => ({ name, url: `/files/${name}`, mimeType, bytes: 1, step: null, width: null, height: null, seconds: null });
  const film = published("cut.mp4");
  const judged = (show: Schema.Json, main = [film]) => judgedIn(reviewProps({ show, main }));

  it("is the files that it names, and what else it says", () => {
    expect(judged(file("cut.mp4"))).toEqual({ files: [film], rest: null });
    for (const named of ["file:///media/run_1/attempt-1/cut.mp4", "cut.mp4"]) expect(judged(named), named).toEqual({ files: [film], rest: null });
    const asked = { ask: "Is it warm?", film: file("cut.mp4") };
    expect(judged(asked)).toEqual({ files: [film], rest: asked });
  });

  // The review page has the run's newest film first, whatever the review asks about.
  it("is only the text, where the run has a film that the review does not name", () => {
    expect(judged("The moon pulls the sea.")).toEqual({ files: [], rest: "The moon pulls the sea." });
  });

  it("is told by its name when the run does not have the file", () => {
    expect(judged([file("cut.mp4"), file("elsewhere.mp4")])).toEqual({ files: [film], rest: [file("cut.mp4"), file("elsewhere.mp4")] });
  });

  it("is what the review page has first, when the workflow names nothing", () => {
    expect(judged(null)).toEqual({ files: [film], rest: null });
    expect(judged(null, [])).toEqual({ files: [], rest: null });
  });
});
