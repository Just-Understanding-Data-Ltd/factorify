import type { Html } from "effect/ui/html";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { SettingsRow } from "@wb/components/shared/settings-section";
import { Button } from "@wb/components/ui/button";
import { Meter } from "@wb/components/ui/meter";
import { caution } from "@wb/features/dashboard/components/caution";
import { Folded } from "@wb/features/dashboard/components/folded";
import { Section } from "@wb/features/dashboard/components/section";
import { roomText, workerQueueText } from "@wb/features/dashboard/queue-room";
import { fmtDateTime, fmtFromNow } from "@wb/lib/format";
import type { WorkerRow } from "@wb/lib/types";

type Load = NonNullable<WorkerRow["load"]>;

/** What a queue of a worker uses up, in the order in which they are listed. */
const RESOURCES: ReadonlyArray<{ readonly id: Load["queues"][number]["resource"]; readonly name: string }> = [
  { id: "gpu", name: "GPU" },
  { id: "general", name: "Processor and memory" },
  { id: "provider", name: "Provider" },
];

const doing = (worker: WorkerRow, now: number | null): string => {
  const { cwnd: limit, in_flight: running, last_heartbeat_at: heard, max_concurrency: most, status } = worker;
  if (status === "offline") return `Last heard from ${now === null ? fmtDateTime(heard) : fmtFromNow(heard, now)}.`;
  return status === "draining" ? "Takes no new work, and finishes what it has." : roomText({ running, limit, most });
};

const machine = ({ disk_free_gb: disk, host_slug: host, ram_free_gb: memory, version }: WorkerRow): string => {
  const free = [memory !== null && `${memory.toFixed(1)} GB of memory`, disk !== null && `${disk.toFixed(0)} GB of disk`].filter((words) => words).join(" and ");
  return [`On ${host}, with ${version === null ? "an unknown version" : `version ${version}`}.`, free && `${free} free.`].filter((words) => words).join(" ");
};

/** A share from 0 to 1 as a bar with its number, or in words when it could not be read. */
const share = <Msg>(h: Html.H<Msg>, worker: string, name: string, part: number | undefined, totalGb?: number) => {
  const percent = Math.round(Math.min(1, Math.max(0, part ?? 0)) * 100);
  const figure = part === undefined ? "Cannot be read" : `${percent}%${totalGb === undefined ? "" : ` of ${Math.round(totalGb)} GB`}`;
  return h.div.key(name).class("space-y-1.5").children(
    h.div.class("flex items-center justify-between gap-2 text-xs").children(h.span.class("text-muted-foreground").children(name), h.span.class("tabular-nums").children(figure)),
    part === undefined ? null : Meter(h, { label: `${name} of ${worker}`, percent, text: figure }),
  );
};

const loadView = <Msg>(h: Html.H<Msg>, worker: string, { cpuBusy, gpuBusy, gpuMemoryFull, gpuMemoryTotalGb, queues }: Load) =>
  h.div.class("space-y-3").children(
    h.div.class("grid grid-cols-1 gap-x-6 gap-y-2 @min-[32rem]/settings-row:grid-cols-3").children(
      share(h, worker, "Processor", cpuBusy),
      share(h, worker, "GPU", gpuBusy),
      gpuMemoryFull === undefined ? null : share(h, worker, "GPU memory", gpuMemoryFull, gpuMemoryTotalGb),
    ),
    queues.length === 0
      ? h.p.class("text-xs text-muted-foreground").children("It has no queues of its own.")
      : h.ul.attr("aria-label", `Queues of ${worker}`).class("space-y-2 text-xs text-muted-foreground").children(
          RESOURCES.flatMap(({ id, name }) =>
            queues
              .filter(({ resource }) => resource === id)
              .map((queue) =>
                h.li.key(queue.name).class("space-y-0.5").children(
                  h.p.class("flex items-baseline gap-2").children(h.span.class("break-all text-foreground").children(queue.name), h.span.class("text-[11px]").children(name)),
                  h.p.children(workerQueueText(queue)),
                ),
              ),
          ),
        ),
  );

/** Whether a worker that takes work, or finishes what it has, runs other code than the control plane. */
const runsOtherVersion = ({ status, version }: WorkerRow, own: string | null): boolean => own !== null && status !== "offline" && version !== own;

/** Every worker: what it does, where it is and how busy its machine is. */
export const WorkersSection = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly workers: ReadonlyArray<WorkerRow>;
    /** The control plane's version; null when it is too old to say. */
    readonly version: string | null;
    readonly now: number | null;
    readonly busy: boolean;
    readonly onDrain: (workerId: string) => Msg;
  },
) => {
  const { busy, now, onDrain, version, workers } = opts;
  if (workers.length === 0) {
    return Section(
      h,
      { title: "Workers" },
      h.p.class("px-4 py-6 text-center text-xs text-muted-foreground").children("No worker yet, so nothing can run. Start one with ", h.code.class("font-mono text-foreground").children("pnpm factorify worker start"), "."),
    );
  }
  return Section(
    h,
    { title: "Workers" },
    ...workers.map((worker) => {
      const { load, name, status, worker_id: id } = worker;
      return SettingsRow(
        h,
        {
          title: [name || id, name && name !== id ? h.span.class("font-mono text-xs font-normal text-muted-foreground").children(id) : null, status === "online" ? null : StatusBadge(h, status)],
          text: [h.span.class("block").children(doing(worker, now)), h.span.class("block break-words").children(machine(worker))],
          control: status === "online" ? Button(h, { variant: "outline", size: "xs", props: { disabled: busy } }).on("click", () => onDrain(id)).children("Stop new work") : undefined,
        },
        runsOtherVersion(worker, version) ? caution(h, `Not the control plane's version (${version}). Update this machine, or start the worker again.`) : null,
        load
          ? status === "offline"
            ? Folded(h, { words: "What it last reported" }, h.div.class("pt-3").children(loadView(h, id, load)))
            : loadView(h, id, load)
          : status === "offline"
            ? null
            : h.p.class("text-xs text-muted-foreground").children("How busy it is comes with its next report. An older version never says."),
      ).key(id);
    }),
  );
};
