import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { absoluteUrl, FromSurfaceSchema, MAX_SURFACE_HEIGHT, mediaFolders, SURFACE_SANDBOX, surfaceDocument, surfacePolicy, ToSurfaceSchema } from "./bridge";

const BASE = "https://factory.example/review";
const said = Schema.is(FromSurfaceSchema);

describe("what a surface may do", () => {
  // @spec INV-WF-185
  it("is to run scripts in a frame that is no part of the workbench", () => {
    expect(SURFACE_SANDBOX).toBe("allow-scripts");
    for (const more of ["allow-same-origin", "allow-forms", "allow-popups", "allow-top-navigation", "allow-downloads"]) expect(SURFACE_SANDBOX).not.toContain(more);
  });

  // @spec INV-WF-185
  it("is to run its own scripts and styles, and to load nothing but the run's files", () => {
    const policy = surfacePolicy(["https://factory.example/v1/artifacts/run_1/"]).split("; ");
    expect(policy).toEqual([
      "default-src 'none'",
      "script-src 'unsafe-inline'",
      "style-src 'unsafe-inline'",
      "img-src data: blob: https://factory.example/v1/artifacts/run_1/",
      "media-src data: blob: https://factory.example/v1/artifacts/run_1/",
      "font-src data:",
      "connect-src 'none'",
      "form-action 'none'",
      "base-uri 'none'",
    ]);
    // With no file to show, nothing is loaded from anywhere.
    expect(surfacePolicy([])).toContain("img-src data: blob:; media-src data: blob:; font-src");
    for (const loose of ["*", "'unsafe-eval'", "https:", "'self'"]) expect(surfacePolicy(["https://factory.example/v1/artifacts/run_1/"]).split(/[ ;]+/)).not.toContain(loose);
  });
});

describe("where a surface loads the run's files from", () => {
  const files = (...urls: ReadonlyArray<string>) => urls.map((url) => ({ url }));

  it("is the folder each is served from, and no other", () => {
    expect(mediaFolders(files("/v1/artifacts/run_1/cut.mp4", "/v1/artifacts/run_1/a%20frame.png?v=2", "https://cdn.example/media/run_1/poster.png"), BASE)).toEqual([
      "https://cdn.example/media/run_1/",
      "https://factory.example/v1/artifacts/run_1/",
    ]);
    expect(mediaFolders([], BASE)).toEqual([]);
  });

  it("is nothing for an address that would end the policy, or that is none", () => {
    const odd = ["/v1/artifacts/run_1;script-src *//x.png", "/v1/artifacts/run 1/x.png", "/v1/artifacts/'unsafe-eval'/x.png", "/v1/artifacts/a,b/x.png", '/v1/artifacts/"/x.png', "data:image/png;base64,AAAA", "blob:https://factory.example/1"];
    for (const folder of mediaFolders(files(...odd), BASE)) expect(folder).toMatch(/^https:\/\/factory\.example\/[A-Za-z0-9%/_.-]*\/$/);
    expect(mediaFolders(files("data:image/png;base64,AAAA", "https://"), BASE)).toEqual([]);
  });

  it("is told to the surface as a whole address, as it has none of its own", () => {
    expect(absoluteUrl("/v1/artifacts/run_1/cut.mp4", BASE)).toBe("https://factory.example/v1/artifacts/run_1/cut.mp4");
    expect(absoluteUrl("https://cdn.example/poster.png", BASE)).toBe("https://cdn.example/poster.png");
    expect(absoluteUrl("https://", BASE)).toBe("https://");
  });
});

describe("the document a surface runs in", () => {
  const made = (surface: Parameters<typeof surfaceDocument>[0], media: ReadonlyArray<string> = []) => surfaceDocument(surface, { origin: "https://factory.example", media });

  // @spec INV-WF-185
  it("has its policy before anything that could run or load, then the bridge, then the workflow's own CSS and HTML", () => {
    const document = made({ html: '<h1 id="title">Is it warm?</h1><script>review.setNote("Yes")</script>', css: "@keyframes rise { from { opacity: 0 } } h1 { animation: rise 1s }" }, ["https://factory.example/v1/artifacts/run_1/"]);
    const at = (text: string) => document.indexOf(text);
    const policy = at('<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'');
    expect(policy).toBeGreaterThan(0);
    expect(document.slice(0, policy)).not.toMatch(/<script|<style|<link|<img/);
    expect([policy, at("<script>"), at("@keyframes rise"), at('<h1 id="title">')].every((position, index, all) => index === 0 || position > (all[index - 1] ?? 0))).toBe(true);
    expect(document).toContain("img-src data: blob: https://factory.example/v1/artifacts/run_1/;");
    expect(document).toContain('<script>review.setNote("Yes")</script>');
  });

  it("gives the surface `review`, which posts to the workbench alone and hears nobody else", () => {
    const document = made({ html: "" });
    expect(document).toContain('host.postMessage(message, "https://factory.example")');
    expect(document).not.toMatch(/postMessage\([^)]*"\*"\)/);
    expect(document).toContain("event.source !== host");
    for (const name of ["onContext", "setData", "pickStep", "setNote", "resize"]) expect(document).toContain(`${name}(`);
    expect(document).toContain('send({ type: "ready" })');
  });

  it("keeps CSS that would close its tag inside it", () => {
    const document = made({ html: "<p>Hi</p>", css: "p { color: red } </style><script>alert(1)</script> </STYLE >" });
    const [, rest = ""] = document.split("p { color: red }");
    expect(rest.slice(0, rest.indexOf("</head>")).match(/<\/style/gi)).toHaveLength(1);
    expect(rest).toContain("<\\/style><script>alert(1)</script> <\\/STYLE >");
  });

  it("needs no CSS", () => {
    expect(made({ html: "<p>Hi</p>" })).toContain("<style></style>\n</head><body>\n<p>Hi</p>\n</body></html>");
  });
});

describe("what a surface says", () => {
  it("is that it has loaded, how high it is, fields for the verdict, a step, a note or a key of the verdict", () => {
    expect(
      [
        { type: "ready" },
        { type: "resize", height: 0 },
        { type: "resize", height: MAX_SURFACE_HEIGHT },
        { type: "setData", data: { flagged: [1, 2], sure: true } },
        { type: "pickStep", step: "storyboard" },
        { type: "setNote", note: "Scene 2 is too dark" },
        { type: "key", key: "g" },
      ].map(said),
    ).toEqual([true, true, true, true, true, true, true]);
  });

  // @spec INV-WF-185
  it("is left unheard when it is anything else", () => {
    const big = { text: "x".repeat(70_000) };
    const unheard = [
      null,
      "ready",
      {},
      { type: "approve" },
      { type: "submit", verdict: "good" },
      { type: "resize" },
      { type: "resize", height: -1 },
      { type: "resize", height: MAX_SURFACE_HEIGHT + 1 },
      { type: "resize", height: "100%" },
      { type: "setData", data: [1] },
      { type: "setData", data: "flagged" },
      { type: "setData", data: big },
      { type: "pickStep", step: 2 },
      { type: "setNote" },
      { type: "key", key: "Enter" },
      { type: "key", key: "G" },
    ];
    expect(unheard.filter(said)).toEqual([]);
  });
});

describe("what a surface is told", () => {
  it("is the run, the review, what is shown, the files, what was attached and how the workbench looks", () => {
    const run = { id: "r1", factoryId: "films", title: "Tides", status: "waiting-human-review", ended: false, armId: "default", input: {}, score: null, createdAt: "2026-12-21T00:00:00.000Z" };
    const told = { type: "init", run, review: null, show: { ask: "Warm?" }, files: [], attachments: [], theme: { scheme: "dark", font: "Inter", colours: { "--foreground": "oklch(0.98 0 0)" } } };
    expect(Schema.decodeUnknownSync(ToSurfaceSchema)(told)).toEqual(told);
    expect(Schema.is(ToSurfaceSchema)({ ...told, type: "update" })).toBe(true);
    expect(Schema.is(ToSurfaceSchema)({ ...told, type: "token" })).toBe(false);
    // Nothing of the workbench's own goes with it: only these fields are a message to a surface.
    expect(Object.keys(ToSurfaceSchema.fields).sort()).toEqual(["attachments", "files", "review", "run", "show", "theme", "type"]);
  });
});
