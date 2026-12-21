import { afterEach, assert, expect, it, vi } from "vitest";
import { localStorageBindings } from "./local-storage";

const bindings = () => {
  const storage = localStorageBindings({
    ENVIRONMENT: "local",
    LOCAL_STORAGE_URL: "http://127.0.0.1:8799",
    LOCAL_STORAGE_TOKEN: "local-token",
  });
  assert.exists(storage);
  return storage;
};

const respondWith = (body: string) => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(body));
  vi.stubGlobal("fetch", fetch);
  return fetch;
};

afterEach(() => {
  vi.unstubAllGlobals();
});

it("copies a view over a SharedArrayBuffer before sending it as a body", async () => {
  const fetch = respondWith("{}");
  const shared = new Uint8Array(new SharedArrayBuffer(4));
  shared.set([1, 2, 3, 4]);

  await bindings().KV.put("key", shared.subarray(1, 3));

  const body = fetch.mock.calls[0]?.[1]?.body;
  assert.instanceOf(body, Uint8Array);
  expect(body.buffer).toBeInstanceOf(ArrayBuffer);
  expect([...body]).toEqual([2, 3]);
});

it("reads multipart and list responses field by field", async () => {
  const { BUCKET } = bindings();
  respondWith('{"uploadId":"upload-1"}');
  const upload = await BUCKET.createMultipartUpload("object");
  expect(upload.uploadId).toBe("upload-1");

  respondWith('{"partNumber":1,"etag":"etag-1"}');
  await expect(upload.uploadPart(1, "part")).resolves.toEqual({
    partNumber: 1,
    etag: "etag-1",
  });

  respondWith(
    '{"objects":[],"delimitedPrefixes":["a/"],"truncated":true,"cursor":"next"}',
  );
  await expect(BUCKET.list()).resolves.toEqual({
    objects: [],
    delimitedPrefixes: ["a/"],
    truncated: true,
    cursor: "next",
  });
});

it("rejects a malformed storage response instead of trusting its shape", async () => {
  const { BUCKET } = bindings();
  respondWith('{"partNumber":"one"}');
  await expect(
    BUCKET.resumeMultipartUpload("object", "upload-1").uploadPart(1, "part"),
  ).rejects.toThrow("Local storage uploadPart returned an invalid response");

  respondWith('{"objects":[],"delimitedPrefixes":[],"truncated":true}');
  await expect(BUCKET.list()).rejects.toThrow(
    "Local storage list returned an invalid response",
  );
});
