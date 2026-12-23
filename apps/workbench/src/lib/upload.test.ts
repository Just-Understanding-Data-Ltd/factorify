import { describe, expect, it } from "vitest";
import { attachmentUploadRequest } from "./upload";

describe("attachment upload request", () => {
  it("sends any file name, including ones outside Latin-1", () => {
    const name = "Screenshot 2026-12-21 at 10.00.00\u202fAM 截图 🎬.png";
    const req = attachmentUploadRequest("run 1", { name, type: "image/png" });
    expect(() => new Headers(req.headers)).not.toThrow();
    expect(new URL(req.path, "http://x").searchParams.get("filename")).toBe(name);
    expect(req.path.startsWith("/v1/runs/run%201/attachments?")).toBe(true);
  });
});
