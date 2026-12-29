/** A review over HTTP: the surface its workflow brings, and the pictures a reviewer attaches to an answer. */
import { ReviewAttachmentSchema, ReviewSubjectSchema } from "@factorify/sdk/protocol";
import { Schema } from "effect";
import { expect, it } from "vitest";
import { articleWorker, boot, postJson, pushRun, readJson, Refused } from "./testing";

const PNG_1X1 = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082",
  "hex",
);
const Uploaded = Schema.Struct({ attachment: Schema.Struct({ artifactId: Schema.String, filename: Schema.String, mediaUrl: Schema.String, mimeType: Schema.String, bytes: Schema.Number, sha256: Schema.String }) });
const Said = Schema.Struct({ annotations: Schema.Array(Schema.Struct({ verdict: Schema.String, note: Schema.NullOr(Schema.String), attachments: Schema.Array(ReviewAttachmentSchema) })) });
const surface = { html: '<ol id="scenes"></ol><script>review.onContext(({ show }) => scenes.append(...show.scenes))</script>', css: "@keyframes rise { from { opacity: 0 } } li { animation: rise 1s }" };

/** A control plane with the run `runId` held at the review "look", which brings a surface. Gives how to upload a picture to a run, and to answer. */
const held = async (runId: string) => {
  const { base } = await boot({ workerBearerToken: "secret" });
  for (const id of [runId, "run_other"]) expect((await pushRun(base, id)).status).toBe(200);
  const worker = articleWorker(base, "worker-1", "secret");
  await worker.register();
  expect((await worker.claim())?.id).toBe(runId);
  await worker.call("start-step", runId, 1, { name: "draft", kind: "step" });
  await worker.call("finish-step", runId, 1, { name: "draft", kind: "step", outcome: { ok: true, value: "The draft" }, durationMs: 5 });
  const review = (more: object = {}) => ({ wait: { kind: "review", name: "look", rewindTo: "draft", show: { scenes: ["Dawn", "Noon"] }, surface, ...more } });
  const upload = async (to: string, filename: string) =>
    (await readJson(fetch(`${base}/v1/runs/${to}/attachments?filename=${filename}`, { method: "POST", headers: { "Content-Type": "image/png" }, body: PNG_1X1 }), Uploaded)).attachment;
  const subject = () => readJson(fetch(`${base}/v1/runs/${runId}/review`), ReviewSubjectSchema);
  const said = async () => (await readJson(fetch(`${base}/v1/annotations?runId=${runId}`), Said)).annotations;
  return { base, worker, review, upload, subject, said };
};

/** What a browser sends of an upload. Only its id is believed, so the rest here is made up. */
const claimed = (artifactId: string) => ({ artifactId, name: "claimed.png", mimeType: "image/png", url: "https://elsewhere.example/claimed.png", bytes: 1, sha256: "claimed" });

it("holds the surface a review brings and the pictures of its answer, and hands them to the step the run goes back to", async () => {
  const { base, worker, review, upload, subject, said } = await held("run_1");
  expect(await worker.call("ask-wait", "run_1", 1, review())).toEqual({ state: "waiting" });
  await worker.call("leave-run", "run_1", 1, { because: { reason: "waiting", names: ["look"] } });

  const waits = await subject();
  expect(waits).toMatchObject({ surface, show: { scenes: ["Dawn", "Noon"] }, review: { name: "look", sendsBackTo: "draft" } });
  const approvalId = waits.review?.approvalId ?? "";

  const hands = await upload("run_1", "hands.png");
  expect(hands.filename).toMatch(/^att_[a-z0-9]+-hands\.png$/);
  const kept = { artifactId: hands.artifactId, name: hands.filename, mimeType: "image/png", url: hands.mediaUrl, bytes: PNG_1X1.length, sha256: hands.sha256 };
  const sentBack = await postJson(`${base}/v1/approvals/${approvalId}/resolve`, { decision: "rewind", reviewer: "ann", attachments: [claimed(hands.artifactId)] });
  expect(sentBack.status).toBe(200);
  expect(await said()).toEqual([{ verdict: "rewind", note: null, attachments: [kept] }]);
  expect((await subject()).annotations).toMatchObject([{ verdict: "rewind", attachments: [kept] }]);
  // The picture is served to whoever reads what was said.
  const picture = await fetch(`${base}${kept.url}`);
  expect([picture.status, picture.headers.get("content-type")]).toEqual([200, "image/png"]);

  // The step the run went back to is told what the reviewer attached.
  expect((await worker.claim())?.id).toBe("run_1");
  expect(await worker.call("open-run", "run_1", 2)).toMatchObject({ feedback: { step: "draft", note: "", attachments: [kept] } });
});

it("refuses an answer with a picture of another run, and a surface too large to keep with the run", async () => {
  const { base, worker, review, upload, subject, said } = await held("run_1");
  const tooLarge = await postJson(`${base}/v1/workers/worker-1/ask-wait`, { runId: "run_1", attempt: 1, ...review({ surface: { html: "x".repeat(262_145) } }) }, { Authorization: "Bearer secret" });
  expect(tooLarge.status).toBe(400);
  const noPage = await postJson(`${base}/v1/workers/worker-1/ask-wait`, { runId: "run_1", attempt: 1, ...review({ surface: { file: "board.pdf" } }) }, { Authorization: "Bearer secret" });
  expect(noPage.status).toBe(400);

  expect(await worker.call("ask-wait", "run_1", 1, review({ surface: { file: "board.html" } }))).toEqual({ state: "waiting" });
  await worker.call("leave-run", "run_1", 1, { because: { reason: "waiting", names: ["look"] } });
  const waits = await subject();
  expect(waits.surface).toEqual({ file: "board.html" });

  const elsewhere = await upload("run_other", "other.png");
  const answer = (attachments: ReadonlyArray<object>) => postJson(`${base}/v1/approvals/${waits.review?.approvalId ?? ""}/resolve`, { decision: "approved", reviewer: "ann", attachments });
  const refused = await answer([claimed(elsewhere.artifactId)]);
  expect(refused.status).toBe(400);
  expect(await readJson(refused, Refused)).toMatchObject({ code: "bad_request", error: `Attachment "${elsewhere.artifactId}" not found for run "run_1"` });
  expect((await answer(Array.from({ length: 21 }, () => claimed(elsewhere.artifactId)))).status).toBe(400);
  expect(await said()).toEqual([]);
  expect((await subject()).review?.approvalId).toBe(waits.review?.approvalId);

  // A note outside the review takes a picture too, and only one of this run.
  const note = (attachments: ReadonlyArray<object>) => postJson(`${base}/v1/annotations`, { runId: "run_1", factoryId: "example-editorial", verdict: "note", reviewer: "ann", attachments });
  expect((await note([claimed(elsewhere.artifactId)])).status).toBe(400);
  const own = await upload("run_1", "hands.png");
  expect((await note([claimed(own.artifactId)])).status).toBe(201);
  expect(await said()).toMatchObject([{ verdict: "note", note: null, attachments: [{ artifactId: own.artifactId, name: own.filename, url: own.mediaUrl }] }]);
});
