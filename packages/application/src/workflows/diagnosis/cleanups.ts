/** What a diagnosis says of the disk of each machine that can clean itself up: how full it is, and what its last clean-up did. */
import { type CleanupEnded, DISK_CLEANUP_FACTORY_ID, lastCleanupEnded, lastCleanups } from "@domains/factory-runs";
import type { MachineSpace } from "@domains/hosts";
import { isLow } from "@factorify/cleanup";
import type { FactorifyConfig } from "@factorify/config";
import { attempt } from "@factorify/runtime";
import type { Finding } from "../../platform/schemas-diagnosis";
import type { ControlPlaneDeps } from "../../platform/use-case";
import { ago, counted, oneLine, sentence } from "../../platform/words";
import { cleanableMachines, diskOf, freedInWords, lowInARow, spaceOf } from "../cleanups/sweep";

const HOUR = 3_600_000;

type Deps = Pick<ControlPlaneDeps, "db" | "configStore">;

const gb = (value: number): string => `${Number(value.toFixed(1))} GB`;

/** How full a machine's disk is, in words. */
const spaceInWords = ({ freeGb, totalGb }: MachineSpace): string =>
  freeGb === null ? "a disk that its worker could not measure" : `${gb(freeGb)} free${totalGb === null ? "" : ` of ${gb(totalGb)}`}`;

const lastInWords = (last: (CleanupEnded & { readonly at: string }) | undefined, now: number): string =>
  last === undefined ? "No clean-up of it has ended yet." : `Its last clean-up ended ${ago(last.at, now)}, and ${freedInWords(last)}.`;

const ofMachine = (deps: Deps, config: FactorifyConfig, machine: MachineSpace, now: number): Finding => {
  const { host } = machine;
  const { cleanup } = config;
  const last = lastCleanupEnded(deps.db.orm, { factoryId: DISK_CLEANUP_FACTORY_ID, host });
  const start = `pnpm factorify cp cleanups.start --host ${host} --kind disk`;
  const lastText = lastInWords(last, now);
  if (isLow(diskOf(machine), spaceOf(config))) {
    const passes = lowInARow(lastCleanups(deps.db.orm, { factoryId: DISK_CLEANUP_FACTORY_ID, host, limit: cleanup.lowSpacePasses }));
    const text = `${host} has ${spaceInWords(machine)}: space is low below ${cleanup.minFreeGb} GB or ${cleanup.minFreePct}%. ${lastText}`;
    if (cleanup.remove === "never") return { code: "disk_space", text, todo: `Nothing is removed while remove = "never" under [cleanup]. See what could go: ${start}` };
    if (cleanup.remove === "when_asked") {
      return { code: "disk_space", text, todo: `Clean-ups that start by themselves only plan while remove = "when_asked" under [cleanup]. To remove what may go now: ${start} --apply true` };
    }
    if (passes >= cleanup.lowSpacePasses) {
      return { code: "disk_space", text, todo: `${counted(passes, "clean-up")} in a row freed too little, so the next waits for its time. Free space by hand, or add a folder whose contents may go to [[cleanup_paths]]` };
    }
    return { code: "disk_space", text, todo: `A clean-up starts by itself. To start one now: ${start} --apply true` };
  }
  if (last && last.why !== null) {
    return {
      code: "cleanup_failed",
      text: `The last clean-up of ${host} ${last.status === "passed" ? "removed nothing" : "did not finish"}: ${sentence(oneLine(last.why))}`,
      todo: `See what it planned: pnpm factorify cp runs.entries --runId ${last.runId}`,
    };
  }
  const late = cleanup.everyHours > 0 && last !== undefined && now - Date.parse(last.at) > 2 * cleanup.everyHours * HOUR + HOUR;
  return {
    code: "disk_space",
    text: `${host} has ${spaceInWords(machine)}. ${lastText}`,
    ...(late ? { todo: `Its disk should be cleaned up every ${cleanup.everyHours} hours. See whether a clean-up waits: pnpm factorify cp cleanups.get` } : {}),
  };
};

/** A finding for each machine whose worker can clean it up. */
export const cleanupFindings = (deps: Deps, now: number) =>
  attempt("read the clean-ups", () => {
    const config = deps.configStore.getConfig();
    return cleanableMachines(deps.db).map((machine) => ofMachine(deps, config, machine, now));
  });
