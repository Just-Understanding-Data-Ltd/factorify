import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { scopedNativeDatabasePools, type NativeDatabaseUrls } from "./data";

describe("scopedNativeDatabasePools", () => {
  it("reuses process-scoped pools by URL/schema key and releases them on scope close", async () => {
    const disposed: string[] = [];
    const open = vi.fn((urls: NativeDatabaseUrls) => {
      const env = { opened: urls };
      return {
        env,
        dispose: async () => {
          disposed.push(urls.CONTROL_DB);
        },
      };
    });

    const urlsA: NativeDatabaseUrls = {
      CONTROL_DB: "postgres://localhost:5432/app?options=-csearch_path=wt_a",
      SHARD_0: "postgres://localhost:5432/app?options=-csearch_path=wt_a",
      SHARD_1: "postgres://localhost:5432/app?options=-csearch_path=wt_a",
    };
    const urlsB: NativeDatabaseUrls = {
      CONTROL_DB: "postgres://localhost:5432/app?options=-csearch_path=wt_b",
      SHARD_0: "postgres://localhost:5432/app?options=-csearch_path=wt_b",
      SHARD_1: "postgres://localhost:5432/app?options=-csearch_path=wt_b",
    };

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const pools = yield* scopedNativeDatabasePools(open);
        const first = pools.get(urlsA);
        const second = pools.get(urlsA);
        const third = pools.get(urlsB);
        expect(first).toBe(second);
        expect(first).not.toBe(third);
        expect(pools.size()).toBe(2);
        expect(disposed).toEqual([]);
        return open.mock.calls.length;
      }).pipe(Effect.scoped),
    );

    expect(result).toBe(2);
    expect(disposed).toEqual([urlsA.CONTROL_DB, urlsB.CONTROL_DB]);
  });
});
