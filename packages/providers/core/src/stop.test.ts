import { describe, expect, it, vi } from "vitest";
import { spawnUnlessAborted } from "./stop";

describe("spawnUnlessAborted", () => {
  // @spec INV-DISPATCH-015
  it("never spawns once the attempt's abort signal has fired", () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const spawn = vi.fn(() => ({ pid: 1 }));
    expect(spawnUnlessAborted(ctrl.signal, spawn, () => undefined)).toBeUndefined();
    expect(spawn).not.toHaveBeenCalled();
  });

  // @spec INV-DISPATCH-015
  it("stops the spawned process on a later abort, and not after release", () => {
    const ctrl = new AbortController();
    const stop = vi.fn<() => void>();
    const spawned = spawnUnlessAborted(ctrl.signal, () => ({ pid: 7 }), stop);
    expect(spawned?.process).toEqual({ pid: 7 });
    ctrl.abort();
    ctrl.abort();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledWith({ pid: 7 });

    const later = new AbortController();
    const stopLater = vi.fn<() => void>();
    spawnUnlessAborted(later.signal, () => ({ pid: 8 }), stopLater)?.release();
    later.abort();
    expect(stopLater).not.toHaveBeenCalled();
  });

  it("spawns without a signal", () => {
    expect(spawnUnlessAborted(undefined, () => ({ pid: 9 }), () => undefined)?.process).toEqual({ pid: 9 });
  });
});
