import { rowBuilder } from "@factorify/testing";
import type { PacingSettings } from "./pacing";
import { banditArms } from "./schema";

export const createBanditArmsFactory = rowBuilder(banditArms);

/** Pacing as it is until an operator switches it on. */
export const pacingOff = (): PacingSettings => ({ enabled: false, reserveFloorOf: () => 5, maxBoostMultiplier: 1.8, minThrottleMultiplier: 0.25 });
