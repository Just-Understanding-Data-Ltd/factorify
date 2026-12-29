import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { DEFAULT_REVIEW_SETTINGS, MAX_REVIEW_ATTACHMENTS, MAX_SURFACE_CHARS, OpenRunSchema, passesByRule, RemarksSchema, ReviewSubjectSchema, ReviewSurfaceSchema, ReviewValueSchema, turnedDown, WaitSchema } from "./protocol";

it("reads a run that an older control plane gives, which does not say which arm it is", () => {
  const older = { workflow: { name: "article", version: 1 }, title: "Tides", input: {}, arm: { tone: "dry" }, passMark: 80, finished: [] };
  expect(Schema.decodeUnknownSync(OpenRunSchema)(older)).toEqual(older);
});

const scored = (score: number, blockers = 0) => ({ score, blockers });

describe("the factory's rule for a review", () => {
  const rule = { approvalMode: "auto_approve", autoApproveMinScore: 90, passMark: 80 };

  it("passes work that reaches the factory's own minimum with no hard blocker", () => {
    expect([scored(90), scored(89), scored(95, 1)].map((verdict) => passesByRule(rule, verdict))).toEqual([true, false, false]);
  });

  it("goes by the pass mark when the factory names no minimum", () => {
    const lenient = { ...rule, autoApproveMinScore: null };
    expect([scored(80), scored(79)].map((verdict) => passesByRule(lenient, verdict))).toEqual([true, false]);
  });

  it("passes work that nothing scored, unless the factory names a score to reach", () => {
    expect(passesByRule({ approvalMode: "auto_approve", passMark: 80 }, undefined)).toBe(true);
    expect(passesByRule(rule, undefined)).toBe(false);
  });

  it("leaves every review to a person when the factory says so, or says nothing", () => {
    for (const approvalMode of ["needs_human_approve", null, undefined]) {
      expect(passesByRule({ ...rule, approvalMode }, scored(100))).toBe(false);
    }
  });

  it("holds nothing when a person looks at the work afterwards, whatever it scored", () => {
    const after = { ...rule, approvalMode: "review_after" };
    expect([undefined, scored(100), scored(3, 2)].map((verdict) => passesByRule(after, verdict))).toEqual([true, true, true]);
  });
});

describe("work that its last verdict turned down", () => {
  const verdict = { name: "check", score: 40, blockers: 1, approvedSince: false };
  const ends = (approvalMode: string, last?: typeof verdict) => turnedDown({ approvalMode, passMark: 80 }, last)?.signature;

  it("fails the run, unless somebody or the factory's rule approved it since", () => {
    for (const approvalMode of ["needs_human_approve", "auto_approve"]) {
      expect([ends(approvalMode, verdict), ends(approvalMode, { ...verdict, approvedSince: true }), ends(approvalMode)]).toEqual(["below_pass_mark", undefined, undefined]);
    }
  });

  it("fails nothing when a person looks at the work afterwards", () => {
    expect(ends("review_after", verdict)).toBeUndefined();
  });
});

describe("what a reviewer attaches", () => {
  const hands = { artifactId: "art_1", name: "hands.png", mimeType: "image/png", url: "/v1/artifacts/r1/hands.png", bytes: 10, sha256: "sha" };
  const reads = Schema.decodeUnknownOption(RemarksSchema);

  it("goes with what they say, and with the value the workflow gets", () => {
    expect(Schema.decodeUnknownSync(RemarksSchema)({ note: "Look", attachments: [hands] })).toEqual({ note: "Look", attachments: [hands] });
    expect(Schema.decodeUnknownSync(RemarksSchema)({})).toEqual({});
    const value = { by: "ann", automatic: false, attachments: [hands] };
    expect(Schema.decodeUnknownSync(ReviewValueSchema)(value)).toEqual(value);
  });

  it("names an artifact with all that is known of it, and is no more than an answer can hold", () => {
    const { artifactId: _id, ...unnamed } = hands;
    expect(reads({ attachments: [unnamed] })._tag).toBe("None");
    expect(reads({ attachments: [{ ...hands, bytes: "10" }] })._tag).toBe("None");
    const many = (count: number) => reads({ attachments: Array.from({ length: count }, () => hands) })._tag;
    expect([many(MAX_REVIEW_ATTACHMENTS), many(MAX_REVIEW_ATTACHMENTS + 1)]).toEqual(["Some", "None"]);
  });
});

describe("a surface of a review's own", () => {
  const fits = Schema.is(ReviewSurfaceSchema);
  const asked = (surface: object) => Schema.decodeUnknownOption(WaitSchema)({ kind: "review", name: "look", surface })._tag;

  it("is HTML with its CSS written out, or an .html file of the run", () => {
    expect([{ html: "<h1>Hi</h1>" }, { html: "", css: "h1 { color: red }" }, { file: "board.html" }, { file: "file:///media/r1/Board.HTM" }].map(fits)).toEqual([true, true, true, true]);
    expect([{}, { css: "h1 {}" }, { html: 1 }, { file: "board.png" }, { file: "board.html.exe" }, "<h1>Hi</h1>"].map(fits)).toEqual([false, false, false, false, false, false]);
  });

  it("is kept with the run only when it is small: a larger one is published as a file", () => {
    const html = "x".repeat(MAX_SURFACE_CHARS - 4);
    expect([asked({ html, css: "1234" }), asked({ html, css: "12345" }), asked({ file: "board.html" }), asked({ file: "board.pdf" })]).toEqual(["Some", "None", "Some", "None"]);
    expect(Schema.decodeUnknownSync(WaitSchema)({ kind: "review", name: "look" })).toEqual({ kind: "review", name: "look" });
  });

  it("is always said of a run under review, and null where the review has none", () => {
    const run = { id: "r1", factoryId: "films", title: "Tides", status: "waiting-human-review", ended: false, armId: "default", input: {}, score: null, createdAt: "2026-12-21T00:00:00.000Z" };
    const subject = { run, page: null, show: null, review: null, steps: [], files: [], main: [], compareWith: null, stillMaking: 0, annotations: [], settings: DEFAULT_REVIEW_SETTINGS };
    const reads = Schema.decodeUnknownOption(ReviewSubjectSchema);
    expect([reads(subject)._tag, reads({ ...subject, surface: null })._tag, reads({ ...subject, surface: { file: "board.html" } })._tag]).toEqual(["None", "Some", "Some"]);
  });
});
