import { describe, expect, it } from "vitest";
import { hostHeaderAllowed, validateServerOptions } from "./server-wiring";

describe("validateServerOptions", () => {
  it("accepts loopback defaults without tokens", () => {
    expect(validateServerOptions({ host: "127.0.0.1", port: 4000 })).toBeUndefined();
    expect(validateServerOptions({ host: "localhost", port: 0 })).toBeUndefined();
  });

  it("rejects invalid ports and exposed hosts without tokens", () => {
    expect(validateServerOptions({ host: "127.0.0.1", port: -1 })?.code).toBe("bad_request");
    expect(validateServerOptions({ host: "127.0.0.1", port: 70_000 })?.code).toBe("bad_request");
    expect(validateServerOptions({ host: "0.0.0.0", port: 4000 })?.message).toContain("FACTORIFY_WORKER_TOKEN");
    expect(validateServerOptions({ host: "0.0.0.0", port: 4000, workerBearerToken: "w".repeat(20) })?.message).toContain(
      "FACTORIFY_OPERATOR_TOKEN",
    );
    expect(validateServerOptions({ host: "127.0.0.1", port: 4000, allowedHosts: ["cp.example.com"] })?.message).toContain(
      "FACTORIFY_OPERATOR_TOKEN",
    );
  });

  it("enforces operator token length, worker token companion, and distinctness", () => {
    expect(validateServerOptions({ host: "127.0.0.1", port: 4000, operatorToken: "short" })?.message).toContain("at least 16");
    expect(validateServerOptions({ host: "127.0.0.1", port: 4000, operatorToken: "o".repeat(20) })?.message).toContain(
      "FACTORIFY_WORKER_TOKEN",
    );
    expect(
      validateServerOptions({
        host: "127.0.0.1",
        port: 4000,
        workerBearerToken: "same-token-123456",
        operatorToken: "same-token-123456",
      })?.message,
    ).toContain("must differ");
    expect(
      validateServerOptions({
        host: "0.0.0.0",
        port: 4000,
        workerBearerToken: "worker-token-123456",
        operatorToken: "operator-token-123456",
      }),
    ).toBeUndefined();
  });
});

describe("hostHeaderAllowed", () => {
  it("guards loopback servers against DNS rebinding while honoring allowedHosts", () => {
    expect(hostHeaderAllowed("127.0.0.1", "localhost:4000", [])).toBe(true);
    expect(hostHeaderAllowed("127.0.0.1", "[::1]:4000", [])).toBe(true);
    expect(hostHeaderAllowed("127.0.0.1", "app.localhost:4000", [])).toBe(true);
    expect(hostHeaderAllowed("127.0.0.1", "evil.example.com", [])).toBe(false);
    expect(hostHeaderAllowed("127.0.0.1", "cp.example.com:443", ["cp.example.com"])).toBe(true);
    expect(hostHeaderAllowed("0.0.0.0", "anything.example.com", [])).toBe(true);
  });
});
