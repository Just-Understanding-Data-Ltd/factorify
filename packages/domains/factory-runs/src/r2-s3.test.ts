import { expect, it, onTestFinished, vi } from "@effect/vitest";
import { Effect } from "effect";
import { buildR2SignedRequest, parseListObjectsV2Page, putR2Buffer } from "./r2-s3";

const cfg = { accountId: "acct", bucket: "media", accessKeyId: "AK", secretAccessKey: "SK" };

// The signature was worked out apart from this code, by the steps of AWS Signature Version 4.
it("signs a request as R2 checks it, with every special character of the key and query encoded", () => {
  const { url, headers } = buildR2SignedRequest({
    cfg,
    method: "PUT",
    key: "runs/r1/it's (1).mp4",
    query: { prefix: "a/b", "list-type": "2" },
    payload: Buffer.from("abc"),
    now: new Date("2026-12-21T09:30:00.000Z"),
  });
  expect(url).toBe("https://acct.r2.cloudflarestorage.com/media/runs/r1/it%27s%20%281%29.mp4?list-type=2&prefix=a%2Fb");
  expect(headers.Authorization).toBe(
    "AWS4-HMAC-SHA256 Credential=AK/20261221/auto/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=1163bba3417dd511d7b7a029fa090155a99e0ea6eb6fbeb24370d9a538305e35",
  );
});

// An attached film of 100 MB needs more than a minute on a slow line.
it.effect("gives a body that is in memory more time the larger it is", () => Effect.gen(function* () {
  vi.stubGlobal("fetch", () => Promise.resolve(new Response()));
  const timeouts = vi.spyOn(AbortSignal, "timeout");
  onTestFinished(() => timeouts.mockRestore());
  yield* putR2Buffer({ cfg, key: "film.mp4", body: Buffer.alloc(5_000_000), contentType: "video/mp4" });
  expect(timeouts.mock.calls).toEqual([[70_000]]);
}));

it.effect("says why R2 could not be reached, and what to do when it refuses the key", () => Effect.gen(function* () {
  const put = () => Effect.flip(putR2Buffer({ cfg, key: "a.txt", body: Buffer.from("a"), contentType: "text/plain" }));
  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND r2.example") })));
  expect((yield* put()).message).toBe("fetch failed: getaddrinfo ENOTFOUND r2.example");
  vi.stubGlobal("fetch", () => Promise.resolve(new Response("", { status: 403 })));
  expect(yield* put()).toMatchObject({ status: 403, message: 'R2 PUT returned HTTP 403. Check the R2 key, and that it may use the bucket "media"' });
}));

it("reads the objects of a listing, and where a listing that was cut off goes on", () => {
  const contents = "<Contents><Key>backups/sqlite/a.db</Key><LastModified>2026-12-20T01:00:00.000Z</LastModified><Size>1234</Size></Contents>";
  const objects = [{ key: "backups/sqlite/a.db", lastModifiedIso: "2026-12-20T01:00:00.000Z", size: 1234 }];
  expect(parseListObjectsV2Page(`<ListBucketResult>${contents}</ListBucketResult>`).objects).toEqual(objects);
  expect(
    parseListObjectsV2Page(`<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>tok&amp;2</NextContinuationToken>${contents}</ListBucketResult>`),
  ).toMatchObject({ isTruncated: true, nextContinuationToken: "tok&2", objects });
});
