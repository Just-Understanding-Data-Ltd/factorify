import {
  defaultFactorifyConfig,
  LEASE_TTL_MAX_SEC,
  type FactorifyConfig,
  type ConfigWarning,
  type FactorifyMachine,
  type FactorifyProviderConfig,
  type FactorifyQueueConfig,
  type TidyFolder,
} from "./factorify-config.ts";
import { GONE_SETTINGS } from "./gone-settings.ts";
import { lastPartOf, tidyFolderFaults } from "./tidy-folders.ts";
import { between, makeTomlReader, shown, type TomlSettings, wholeBetween } from "./toml-reader.ts";
import { scanToml, type TomlTable, withValue } from "./toml.ts";

const quoteToml = (value: string): string =>
  `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

const formatStringArray = (items: ReadonlyArray<string>): string =>
  `[${items.map(quoteToml).join(", ")}]`;

const NO_SPEND_CAP = "# spend_cap_millicents = 2500000  # no spend cap unless set: billed spend per UTC day ($25.00) after which its runs wait";

const renderQueueBlock = (q: FactorifyQueueConfig): string =>
  [
    "[[queues]]",
    `id = ${quoteToml(q.id)}`,
    `kind = ${quoteToml(q.kind)}`,
    `max_concurrency = ${q.maxConcurrency}`,
    q.spendCapMillicents === null ? NO_SPEND_CAP : `spend_cap_millicents = ${q.spendCapMillicents}`,
  ].join("\n");

const renderMachineBlock = ({ name, ssh, folder, verticals }: FactorifyMachine): string =>
  [
    "[[machines]]",
    `name = ${quoteToml(name)}`,
    `ssh = ${quoteToml(ssh)}`,
    `folder = ${quoteToml(folder)}`,
    ...(verticals.length > 0 ? [`verticals = ${formatStringArray(verticals)}`] : []),
  ].join("\n");

const TIDY_TABLE = "tidy_folders";

const renderTidyFolderBlock = ({ path, olderThanHours, how, as, prefix, depth }: TidyFolder): string =>
  [
    `[[${TIDY_TABLE}]]`,
    `path = ${quoteToml(path)}`,
    olderThanHours % 24 === 0 ? `older_than_days = ${olderThanHours / 24}` : `older_than_hours = ${olderThanHours}`,
    `how = ${quoteToml(how)}`,
    ...(how === "archive" && as !== lastPartOf(path) ? [`as = ${quoteToml(as)}`] : []),
    ...(prefix === "" ? [] : [`prefix = ${quoteToml(prefix)}`]),
    ...(depth === 1 ? [] : [`depth = ${depth}`]),
  ].join("\n");

const SO_IDLE = `This [[${TIDY_TABLE}]] does nothing.`;

/**
 * One [[tidy_folders]] block, or nothing when any of it cannot be used as it is written. A worker deletes by
 * these, so a value is never replaced by another one: the line that is wrong is named, and the block is left out.
 */
const readTidyFolder = (block: TomlSettings): ReadonlyArray<TidyFolder> => {
  const path = block.needed("path");
  if (path === undefined) return [];
  let usable = true;
  const refuse = (key: string, what: string) => {
    usable = false;
    if (block.lineOf(key) === undefined) block.idle(`${key} ${what}`);
    else block.warn(key, `${what} ${SO_IDLE}`);
  };
  const text = (key: string, unset: string): string => {
    const value = block.written(key);
    if (value === undefined) return unset;
    if (typeof value === "string") return value;
    refuse(key, `must be text in quotes, not ${shown(value)}.`);
    return unset;
  };
  const amount = (key: string, unset: number): number => {
    const value = block.written(key);
    if (value === undefined) return unset;
    if (typeof value === "number" && value > 0) return value;
    refuse(key, `must be a number above 0, not ${shown(value)}.`);
    return unset;
  };

  const ages = ["older_than_hours", "older_than_days"].filter((key) => block.written(key) !== undefined);
  const olderThanHours = amount("older_than_hours", 0) + amount("older_than_days", 0) * 24;
  if (ages.length === 2) refuse("older_than_hours", "is set beside older_than_days, and only one of the two can count.");
  if (ages.length === 0) refuse("older_than_days", "or older_than_hours is needed: a number above 0.");

  const written = text("how", "remove");
  const how = (["remove", "archive"] as const).find((one) => one === written);
  if (how === undefined) refuse("how", `must be "remove" or "archive", not ${shown(written)}.`);
  const isNamed = block.written("as") !== undefined;
  const as = text("as", lastPartOf(path));
  if (isNamed && how === "remove") block.warn("as", 'does nothing unless how = "archive".');
  const prefix = text("prefix", "");
  const depth = amount("depth", 1);
  if (how === undefined) return [];

  const folder = { path, olderThanHours, how, as, prefix, depth };
  // Its age was looked at above, under the name that is written.
  for (const { setting, what } of tidyFolderFaults(folder)) if (setting !== "older_than_hours") refuse(setting, what);
  return usable ? [folder] : [];
};

const EXAMPLE_TIDY_FOLDER = renderTidyFolderBlock({ path: "~/renders", olderThanHours: 30 * 24, how: "archive", as: "old-renders", prefix: "", depth: 1 }).replace(/^/gm, "# ");

const PACING_TABLE = "provider_pacing";
const PROVIDER_TABLE = "providers";

/** At 100 nothing would be left to use. A high one keeps most of a limit for work outside Factorify. */
const RESERVE_RANGE = between(0, 95);

const renderPacingTable = ({ enabled, reserveFloorPct, maxBoostMultiplier, minThrottleMultiplier }: FactorifyConfig["providerPacing"]): string =>
  [
    `[${PACING_TABLE}]`,
    "# Opt-in: a run whose arm the control plane chooses goes more often to arms whose agents have plenty left of their",
    "# limits, and less often to arms whose agents would run out before their limits start again. Workers ask Claude Code,",
    "# Codex and Antigravity what is left. The switch on the Bandits page writes `enabled` here, and counts at once.",
    `enabled = ${enabled}`,
    "# Once this percentage is left of a limit, the arms that use it up are left out while another can be chosen, and an",
    "# agent with fallbacks hands over to one of them. It holds for each provider without one of its own in [[providers]].",
    `reserve_floor_pct = ${reserveFloorPct}`,
    "# The most and the least that the chance of an arm is multiplied by.",
    `max_boost_multiplier = ${maxBoostMultiplier}`,
    `min_throttle_multiplier = ${minThrottleMultiplier}`,
  ].join("\n");

/** Stands where a provider's own reserve would. */
const NO_OWN_RESERVE = "# reserve_floor_pct = 20  # as [provider_pacing] says, unless it is set here";

const renderProviderBlock = ({ id, reserveFloorPct, stopAtReserve }: FactorifyProviderConfig): string =>
  ["[[providers]]", `id = ${quoteToml(id)}`, ...(stopAtReserve ? ["stop_at_reserve = true"] : []), reserveFloorPct === null ? NO_OWN_RESERVE : `reserve_floor_pct = ${reserveFloorPct}`].join("\n");

const EXAMPLE_PROVIDER = renderProviderBlock({ id: "claude", reserveFloorPct: 20, stopAtReserve: false }).replace(/^/gm, "# ");

const EXAMPLE_MACHINE = renderMachineBlock({ name: "builder", ssh: "me@builder", folder: "~/factorify", verticals: ["my-work"] }).replace(/^/gm, "# ");

/**
 * Renders a richly documented config.toml suitable for control-plane installation.
 * Spend caps are OFF by default.
 */
export const renderDocumentedConfigToml = (
  cfg: FactorifyConfig = defaultFactorifyConfig,
): string => {
  const spendCapLines = [
    `enforced = ${cfg.spend.enforced}`,
    cfg.spend.perRunMaxMillicents !== null
      ? `per_run_max_millicents = ${cfg.spend.perRunMaxMillicents}`
      : "# per_run_max_millicents = 25000  # Uncomment when enforced = true ($0.25)",
    cfg.spend.dailyUtcMaxMillicents !== null
      ? `daily_utc_max_millicents = ${cfg.spend.dailyUtcMaxMillicents}`
      : "# daily_utc_max_millicents = 5000000  # Uncomment when enforced = true ($50.00)",
    `allowed_billed_providers = ${formatStringArray(cfg.spend.allowedBilledProviders)}`,
  ].join("\n");

  const queueBlocks = (cfg.queues.length > 0 ? cfg.queues : defaultFactorifyConfig.queues)
    .map(renderQueueBlock)
    .join("\n\n");

  return [
    "# Factorify Control Plane Configuration (config.toml)",
    "# Auto-generated on first control-plane install/startup. Safe to edit and version per host.",
    "# Never place plaintext API keys here; keep secrets in runtime.env or 1Password.",
    "# Addresses, tokens, the database and R2 are set with environment variables: see docs/SETTINGS.md.",
    "",
    "[control_plane]",
    "# Where `factorify worker start` looks for the worker token.",
    `secrets_env_path = ${quoteToml(cfg.controlPlane.secretsEnvPath)}`,
    "",
    "[storage]",
    "# The largest finished file a worker without R2 or a shared folder may send through the control plane.",
    `worker_upload_max_mb = ${cfg.storage.workerUploadMaxMb}`,
    "# Opt-in, and needs R2: move the finished files of closed runs from the artifacts folder to R2. A local file is",
    "# deleted only once R2 has given back the same bytes, and stays reachable at the same address.",
    `move_local_files_to_r2 = ${cfg.storage.moveLocalFilesToR2}`,
    `local_files_max_age_days = ${cfg.storage.localFilesMaxAgeDays}`,
    "# Below this much free disk, files of closed runs move whatever their age. 0 looks at age alone.",
    `local_files_min_free_gb = ${cfg.storage.localFilesMinFreeGb}`,
    "# A worker removes the working folder of a run this many minutes after the run ended, once every file the run",
    "# published is where the control plane serves it from. 0 leaves the folder to run_folder_idle_days.",
    `run_folder_minutes_after_end = ${cfg.storage.runFolderMinutesAfterEnd}`,
    "# The same for a run that waits for a person. Only for workflows whose later steps make again what they do not",
    "# find in the folder. 0 keeps the folder for as long as the run waits.",
    `run_folder_minutes_while_waiting = ${cfg.storage.runFolderMinutesWhileWaiting}`,
    "# A working folder that nothing touched for this many days is removed, whatever became of its run.",
    `run_folder_idle_days = ${cfg.storage.runFolderIdleDays}`,
    "# A worker whose disk has fewer GB free than this removes the folders of runs that are over at once, and of those",
    "# that wait when run_folder_minutes_while_waiting is set, the one that rested longest first. People are told. 0 never does.",
    `worker_low_free_gb = ${cfg.storage.workerLowFreeGb}`,
    "# A worker whose disk has fewer GB free than this takes no new run until there is room again. 0 sets no floor.",
    `worker_min_free_gb = ${cfg.storage.workerMinFreeGb}`,
    "",
    "[backups]",
    "# Needs R2: a checked copy of the database goes there this often, counted from the last one, from 1 hour to 168",
    "# (a week). 0 makes none until you ask with `factorify backup-db`.",
    `every_hours = ${cfg.backups.everyHours}`,
    "# How many copies stay in the bucket. Older ones are deleted once a new one is there.",
    `keep_latest = ${cfg.backups.keepLatest}`,
    "",
    "[spend]",
    "# Spend caps are OFF by default. Set enforced = true and uncomment caps to enforce hard limits.",
    spendCapLines,
    "",
    "[alerts]",
    "# Emailed through Resend when RESEND_API_KEY and both addresses are set; otherwise alerts stay in the workbench.",
    `from_address = ${quoteToml(cfg.alerts.fromAddress)}`,
    `to_address = ${quoteToml(cfg.alerts.toAddress)}`,
    `dedupe_cooldown_minutes = ${cfg.alerts.dedupeCooldownMinutes}`,
    "# After this many identical failures in a row you get an alert, and the queue runs one at a time until a run passes or waits for a person.",
    `andon_consecutive_failures = ${cfg.alerts.andonConsecutiveFailures}`,
    "",
    "[workers]",
    "# How often the control plane looks for workers that went away, sleeps that are over and runs that take too long.",
    `heartbeat_interval_sec = ${cfg.workers.heartbeatIntervalSec}`,
    "# A worker that was not heard from for this long loses its runs, which another one then takes over.",
    `lease_reclaim_ttl_sec = ${cfg.workers.leaseReclaimTtlSec}`,
    "# A program that a step runs, or an agent, is stopped when it has printed nothing and computed nothing for this long. 0 leaves it to its time limit.",
    `hung_after_min = ${cfg.workers.hungAfterMin}`,
    "",
    renderPacingTable(cfg.providerPacing),
    "",
    "# Providers: what holds for one alone. One that you add on the Providers page or through the API gets its block here",
    "# by itself, and a change of its reserve there is written to it. id is the one that the Providers page shows.",
    "# With stop_at_reserve = true it is not asked at all once only its reserve is left: a step that has nobody else waits.",
    cfg.providers.length > 0 ? cfg.providers.map(renderProviderBlock).join("\n\n") : EXAMPLE_PROVIDER,
    "",
    "[adaptive_queues]",
    "# Opt-in: each queue finds how many runs at once it can take, up to its max_concurrency. It goes up by one after",
    "# grow_after_runs good runs while full, and is multiplied by shrink_factor when a run meets a rate limit, an overload",
    "# or a lack of memory. slow_step_factor = 3 also does that when steps take three times as long as usual. It suits",
    "# factories whose steps always take about as long; 0 ignores how long they take.",
    `enabled = ${cfg.adaptiveQueues.enabled}`,
    `grow_after_runs = ${cfg.adaptiveQueues.growAfterRuns}`,
    `shrink_factor = ${cfg.adaptiveQueues.shrinkFactor}`,
    `cooldown_sec = ${cfg.adaptiveQueues.cooldownSec}`,
    `slow_step_factor = ${cfg.adaptiveQueues.slowStepFactor}`,
    "",
    "[gepa]",
    "# Opt-in: an agent reads what went wrong in the runs of a factory that has `improve` set, and proposes better",
    "# instructions as a candidate arm. No run uses a candidate until you make it active.",
    `enabled = ${cfg.gepa.enabled}`,
    "# Propose by itself after this many more finished runs of a factory. 0 waits for you to ask.",
    `every_runs = ${cfg.gepa.everyRuns}`,
    "# The most proposals in one UTC day, asked for or not.",
    `max_per_day = ${cfg.gepa.maxPerDay}`,
    "# A factory with this many undecided candidates gets no more by itself.",
    `max_open_candidates = ${cfg.gepa.maxOpenCandidates}`,
    `max_traces = ${cfg.gepa.maxTraces}`,
    "# Who proposes: a provider instance, and its model and reasoning (empty for its own default).",
    `provider = ${quoteToml(cfg.gepa.provider)}`,
    `model = ${quoteToml(cfg.gepa.model)}`,
    `reasoning = ${quoteToml(cfg.gepa.reasoning)}`,
    "",
    "[runs]",
    "# Durable signal bounds: a send over either limit is refused with payload_too_large.",
    `max_open_signals_per_run = ${cfg.runs.maxOpenSignalsPerRun}`,
    `signal_payload_max_bytes = ${cfg.runs.signalPayloadMaxBytes}`,
    "# A run with this many child runs refuses to spawn another (bad_request).",
    `max_children_per_run = ${cfg.runs.maxChildrenPerRun}`,
    "# What a child run spawned without a policy does when its parent closes first:",
    '# "terminate", "request_cancel" (cancel it, or ask its running attempt to) or "abandon" (leave it running).',
    `parent_close_policy = ${quoteToml(cfg.runs.parentClosePolicy)}`,
    "",
    "[schedules]",
    "# A due slot older than this (for example after downtime) is skipped and recorded as missed.",
    `catch_up_window_sec = ${cfg.schedules.catchUpWindowSec}`,
    "",
    "[retention]",
    "# Journal, signals, activities and spans of a closed run are pruned after this many days, and it cannot be resumed after that.",
    "# factory_events and audit_log are kept forever.",
    `closed_run_history_days = ${cfg.retention.closedRunHistoryDays}`,
    "",
    "[retry]",
    "# A retryable failure or a lost lease waits min(max_interval_sec, initial_interval_sec x backoff_coefficient^(n - 1))",
    "# before attempt n + 1; after max_attempts tries the run fails or is dead-lettered instead. 0 s retries at once.",
    `initial_interval_sec = ${cfg.retry.initialIntervalSec}`,
    `backoff_coefficient = ${cfg.retry.backoffCoefficient}`,
    `max_interval_sec = ${cfg.retry.maxIntervalSec}`,
    `max_attempts = ${cfg.retry.maxAttempts}`,
    "",
    "# Your other machines, for `factorify update --all`. ssh is what you type after ssh, and folder is the checkout there.",
    "# verticals are folders in verticals/ that git ignores: they are copied there before each update.",
    cfg.machines.length > 0 ? cfg.machines.map(renderMachineBlock).join("\n\n") : EXAMPLE_MACHINE,
    "",
    "# Folders that every worker tidies on its own machine, each time it clears the working folders of runs: what nothing",
    '# has written to for older_than_days (or older_than_hours) goes. path is from the root of the disk, or from the home',
    '# folder of the worker with "~/". how = "archive" keeps a folder in R2 first, under folders/<as>/, and removes it only',
    "# once every file came back the same. prefix names what is looked at, and hidden things only with one like",
    '# ".partial-". depth = 2 looks at what lies in the folders of path. A folder with a file KEEP in it stays, and so does',
    "# a checkout of a repository. `factorify tidy --dry-run` says what would go.",
    cfg.tidyFolders.length > 0 ? cfg.tidyFolders.map(renderTidyFolderBlock).join("\n\n") : EXAMPLE_TIDY_FOLDER,
    "",
    "# Queues: new queues created via API/CLI/UI are added here automatically without a spend cap.",
    queueBlocks,
    "",
  ].join("\n");
};

/** What config.toml says, and which of it does nothing. */
export interface ReadConfig {
  readonly config: FactorifyConfig;
  readonly warnings: ReadonlyArray<ConfigWarning>;
  /** What the [[queues]] blocks set, as it is used. */
  readonly queueSettings: ReadonlyArray<QueueSetting>;
  /** Whom the [[providers]] blocks are about. */
  readonly providerBlocks: ReadonlyArray<{ readonly id: string; readonly line: number }>;
}

/** In the list of who may be paid, a name that no provider has. */
export const NOBODY = "";

/** One setting written for a queue, by the name it has in config.toml. */
interface QueueSetting {
  readonly queueId: string;
  readonly key: "kind" | "max_concurrency" | "spend_cap_millicents";
  readonly value: string | number | null;
  readonly line: number;
}

/**
 * Reads config.toml over `base`. A value that cannot be used is replaced by one that can, and named in
 * `warnings`, as is everything that nothing reads. Throws on a table header it cannot read.
 */
export const readFactorifyConfigToml = (tomlText: string): ReadConfig => {
  const base = defaultFactorifyConfig;
  const toml = makeTomlReader(scanToml(tomlText), GONE_SETTINGS);
  const cp = toml.table("control_plane");
  const st = toml.table("storage");
  const bk = toml.table("backups");
  const sp = toml.table("spend");
  const al = toml.table("alerts");
  const wk = toml.table("workers");
  const pp = toml.table(PACING_TABLE);
  const aq = toml.table("adaptive_queues");
  const gp = toml.table("gepa");
  const rn = toml.table("runs");
  const sc = toml.table("schedules");
  const rt = toml.table("retention");
  const ry = toml.table("retry");

  const queueBlocks = toml.list("queues");
  const queueSettings: Array<QueueSetting> = [];
  const queues = queueBlocks.flatMap((q): ReadonlyArray<FactorifyQueueConfig> => {
    const id = q.needed("id");
    if (id === undefined) return [];
    const noted = <A extends QueueSetting["value"]>(key: QueueSetting["key"], value: A): A => {
      const line = q.lineOf(key);
      if (line !== undefined) queueSettings.push({ queueId: id, key, value, line });
      return value;
    };
    // Older files name a policy. Runs go by their priority whatever it says, so any other policy gets a warning.
    const priorityPolicy = q.choice("priority_policy", ["fifo", "priority", "deadline"], "priority");
    if (priorityPolicy !== "priority") {
      q.warn("priority_policy", `= "${priorityPolicy}" does nothing: runs of every queue go by their priority, and then by age.`);
    }
    return [
      {
        id,
        kind: noted("kind", q.choice("kind", ["intake", "resource"], "intake")),
        maxConcurrency: noted("max_concurrency", q.number("max_concurrency", 3, wholeBetween(1, 64))),
        spendCapMillicents: noted("spend_cap_millicents", q.limit("spend_cap_millicents", null)),
      },
    ];
  });

  const machines = toml.list("machines").flatMap((machine): ReadonlyArray<FactorifyMachine> => {
    const name = machine.needed("name");
    const ssh = name === undefined ? undefined : machine.needed("ssh");
    const folder = ssh === undefined ? undefined : machine.needed("folder");
    if (name === undefined || ssh === undefined || folder === undefined) return [];
    return [{ name, ssh, folder, verticals: machine.texts("verticals", []) }];
  });

  const tidyFolders = toml.list(TIDY_TABLE).flatMap(readTidyFolder);

  const providers = new Map<string, FactorifyProviderConfig>();
  const providerLines = new Map<string, number>();
  for (const block of toml.list(PROVIDER_TABLE)) {
    const id = block.needed("id");
    if (id === undefined) continue;
    if (providers.delete(id)) block.warn("id", `= "${id}" is there already, further up. Only this block counts.`);
    providers.set(id, { id, reserveFloorPct: block.own("reserve_floor_pct", `[${PACING_TABLE}]`, RESERVE_RANGE), stopAtReserve: block.flag("stop_at_reserve", false) });
    providerLines.set(id, block.lineOf("id") ?? 1);
  }

  // 0 s makes a requeued run claimable at once.
  const retryInitialSec = ry.number("initial_interval_sec", base.retry.initialIntervalSec, between(0, 86_400));

  const config: FactorifyConfig = {
    controlPlane: {
      secretsEnvPath: cp.text("secrets_env_path", base.controlPlane.secretsEnvPath),
    },
    storage: {
      workerUploadMaxMb: st.number("worker_upload_max_mb", base.storage.workerUploadMaxMb, between(1)),
      moveLocalFilesToR2: st.flag("move_local_files_to_r2", base.storage.moveLocalFilesToR2),
      // A day at least: a run that only just closed may still be looked at or done again.
      localFilesMaxAgeDays: st.number("local_files_max_age_days", base.storage.localFilesMaxAgeDays, between(1, 3650)),
      localFilesMinFreeGb: st.number("local_files_min_free_gb", base.storage.localFilesMinFreeGb, between(0)),
      runFolderMinutesAfterEnd: st.number("run_folder_minutes_after_end", base.storage.runFolderMinutesAfterEnd, between(0)),
      runFolderMinutesWhileWaiting: st.number("run_folder_minutes_while_waiting", base.storage.runFolderMinutesWhileWaiting, between(0)),
      // A day at least: a step may leave its folder alone for hours while it waits for a model.
      runFolderIdleDays: st.number("run_folder_idle_days", base.storage.runFolderIdleDays, between(1, 3650)),
      workerLowFreeGb: st.number("worker_low_free_gb", base.storage.workerLowFreeGb, between(0)),
      workerMinFreeGb: st.number("worker_min_free_gb", base.storage.workerMinFreeGb, between(0)),
    },
    backups: {
      // Each one copies and uploads the whole database, so an hour is the shortest wait.
      everyHours: bk.number("every_hours", base.backups.everyHours, (hours) => (hours > 0 ? wholeBetween(1, 168)(hours) : 0)),
      // One at least: otherwise a backup would delete itself.
      keepLatest: bk.number("keep_latest", base.backups.keepLatest, wholeBetween(1, 10_000)),
    },
    spend: {
      enforced: sp.limitsFlag("enforced", base.spend.enforced),
      perRunMaxMillicents: sp.limit("per_run_max_millicents", base.spend.perRunMaxMillicents),
      dailyUtcMaxMillicents: sp.limit("daily_utc_max_millicents", base.spend.dailyUtcMaxMillicents),
      allowedBilledProviders: sp.payees("allowed_billed_providers", base.spend.allowedBilledProviders, NOBODY),
    },
    alerts: {
      fromAddress: al.text("from_address", base.alerts.fromAddress),
      toAddress: al.text("to_address", base.alerts.toAddress),
      dedupeCooldownMinutes: al.number("dedupe_cooldown_minutes", base.alerts.dedupeCooldownMinutes, between(0)),
      andonConsecutiveFailures: al.number("andon_consecutive_failures", base.alerts.andonConsecutiveFailures, wholeBetween(1)),
    },
    workers: {
      // The worker renews its lease every 30 s, so a TTL under 60 s expires between renewals and
      // every job is reclaimed; an interval of 0 would run the sweep in a busy loop.
      heartbeatIntervalSec: wk.number("heartbeat_interval_sec", base.workers.heartbeatIntervalSec, between(5, 300)),
      leaseReclaimTtlSec: wk.number("lease_reclaim_ttl_sec", base.workers.leaseReclaimTtlSec, between(60, LEASE_TTL_MAX_SEC)),
      hungAfterMin: wk.number("hung_after_min", base.workers.hungAfterMin, between(0)),
    },
    providerPacing: {
      enabled: pp.flag("enabled", base.providerPacing.enabled),
      reserveFloorPct: pp.number("reserve_floor_pct", base.providerPacing.reserveFloorPct, RESERVE_RANGE),
      // Each on its own side of 1, and never 0: only the reserve leaves an arm out.
      maxBoostMultiplier: pp.number("max_boost_multiplier", base.providerPacing.maxBoostMultiplier, between(1, 10)),
      minThrottleMultiplier: pp.number("min_throttle_multiplier", base.providerPacing.minThrottleMultiplier, between(0.01, 1)),
    },
    adaptiveQueues: {
      enabled: aq.flag("enabled", base.adaptiveQueues.enabled),
      growAfterRuns: aq.number("grow_after_runs", base.adaptiveQueues.growAfterRuns, wholeBetween(1, 1000)),
      // At 1 or above the limit would never come down.
      shrinkFactor: aq.number("shrink_factor", base.adaptiveQueues.shrinkFactor, between(0.1, 0.9)),
      cooldownSec: aq.number("cooldown_sec", base.adaptiveQueues.cooldownSec, between(0, 86_400)),
      slowStepFactor: aq.number("slow_step_factor", base.adaptiveQueues.slowStepFactor, (factor) => (factor > 0 ? Math.max(1.1, factor) : 0)),
    },
    gepa: {
      enabled: gp.flag("enabled", base.gepa.enabled),
      everyRuns: gp.number("every_runs", base.gepa.everyRuns, wholeBetween(0, 1_000_000)),
      maxPerDay: gp.number("max_per_day", base.gepa.maxPerDay, wholeBetween(0, 1000)),
      maxOpenCandidates: gp.number("max_open_candidates", base.gepa.maxOpenCandidates, wholeBetween(1, 100)),
      maxTraces: gp.number("max_traces", base.gepa.maxTraces, wholeBetween(1, 50)),
      provider: gp.text("provider", base.gepa.provider, (provider) => provider || base.gepa.provider),
      model: gp.text("model", base.gepa.model),
      reasoning: gp.text("reasoning", base.gepa.reasoning),
    },
    runs: {
      maxOpenSignalsPerRun: rn.number("max_open_signals_per_run", base.runs.maxOpenSignalsPerRun, between(1)),
      signalPayloadMaxBytes: rn.number("signal_payload_max_bytes", base.runs.signalPayloadMaxBytes, between(2)),
      maxChildrenPerRun: rn.number("max_children_per_run", base.runs.maxChildrenPerRun, between(1)),
      parentClosePolicy: rn.choice("parent_close_policy", ["terminate", "request_cancel", "abandon"], base.runs.parentClosePolicy),
    },
    queues: queueBlocks.length > 0 ? queues : base.queues,
    schedules: {
      catchUpWindowSec: sc.number("catch_up_window_sec", base.schedules.catchUpWindowSec, between(60, 7 * 86_400)),
    },
    retention: {
      // A day at least: a smaller window would prune the history of runs that only just closed.
      closedRunHistoryDays: rt.number("closed_run_history_days", base.retention.closedRunHistoryDays, between(1, 3650)),
    },
    retry: {
      initialIntervalSec: retryInitialSec,
      // Below 1 the wait would shrink with each attempt.
      backoffCoefficient: ry.number("backoff_coefficient", base.retry.backoffCoefficient, between(1, 10)),
      // The cap is never below the first wait.
      maxIntervalSec: ry.number("max_interval_sec", base.retry.maxIntervalSec, between(retryInitialSec, 86_400)),
      maxAttempts: ry.number("max_attempts", base.retry.maxAttempts, wholeBetween(1, 100)),
    },
    machines,
    providers: [...providers.values()],
    tidyFolders,
  };
  return { config, warnings: toml.warnings(), queueSettings, providerBlocks: [...providerLines].map(([id, line]) => ({ id, line })) };
};

/** Only the settings, for who has nobody to warn. */
export const parseFactorifyConfigToml = (tomlText: string): FactorifyConfig => readFactorifyConfigToml(tomlText).config;

/** The line break of a file. */
const eolOf = (toml: string): string => (toml.includes("\r\n") ? "\r\n" : "\n");

/** The text with tables added at its end. */
const withTables = (toml: string, tables: string, eol: string): string => {
  const kept = toml.trimEnd();
  return `${kept.length > 0 ? kept + eol + eol : ""}${tables.replaceAll("\n", eol)}${eol}`;
};

const setInPacingTable = (toml: string, key: string, value: string, eol: string): string => {
  const tables = scanToml(toml).tables.filter(({ name, isListed }) => name === PACING_TABLE && !isListed);
  // Of a setting that is written more than once, the last one counts.
  const written = tables.flatMap(({ settings }) => settings.filter((setting) => setting.key === key)).at(-1);
  const [table] = tables;
  const lines = toml.split(/\r?\n/);
  if (written) lines.splice(written.line - 1, 1, withValue(lines[written.line - 1] ?? "", value));
  else if (table) lines.splice(table.line, 0, `${key} = ${value}`);
  return lines.join(eol);
};

/**
 * Turns provider pacing on or off in an existing config.toml, and changes its reserve when given. Only the lines
 * of those settings change, or they are added with their table, so comments, other settings and other tables are kept.
 */
export const setProviderPacingInConfigToml = (
  existingToml: string,
  enabled: boolean,
  reserveFloorPct?: number,
): { readonly toml: string } & ReadConfig => {
  const eol = eolOf(existingToml);
  const reserve = reserveFloorPct === undefined ? undefined : RESERVE_RANGE(reserveFloorPct);
  const hasTable = scanToml(existingToml).tables.some(({ name, isListed }) => name === PACING_TABLE && !isListed);
  if (!hasTable) {
    const toml = withTables(
      existingToml,
      renderPacingTable({ ...defaultFactorifyConfig.providerPacing, enabled, ...(reserve === undefined ? {} : { reserveFloorPct: reserve }) }),
      eol,
    );
    return { toml, ...readFactorifyConfigToml(toml) };
  }
  let toml = setInPacingTable(existingToml, "enabled", String(enabled), eol);
  if (reserve !== undefined) toml = setInPacingTable(toml, "reserve_floor_pct", String(reserve), eol);
  return { toml, ...readFactorifyConfigToml(toml) };
};

const idOf = ({ settings }: TomlTable): string | undefined => {
  const id = settings.filter(({ key }) => key === "id").at(-1)?.value;
  return typeof id === "string" ? id.trim() : undefined;
};

/**
 * Adds or updates a [[queues]] entry in an existing config.toml. Only the matching [[queues]]
 * block changes (or a new block is appended), so comments, unknown keys and other tables are kept.
 */
export const upsertQueueInConfigToml = (
  existingToml: string,
  queue: FactorifyQueueConfig,
): { readonly toml: string } & ReadConfig => {
  const eol = eolOf(existingToml);
  const queues = scanToml(existingToml).tables.filter(({ name, isListed }) => name === "queues" && isListed);
  const match = queues.find((block) => idOf(block) === queue.id);
  let toml: string;
  if (match) {
    const lines = existingToml.split(/\r?\n/);
    const rest = lines.slice(match.lastLine);
    // Below its last setting, so not one of its lines, but written with them.
    while (rest[0] === NO_SPEND_CAP) rest.shift();
    toml = [...lines.slice(0, match.line - 1), renderQueueBlock(queue).replaceAll("\n", eol), ...rest].join(eol);
  } else {
    // With no [[queues]] block the parser falls back to the default queues; write them out
    // so adding a queue does not silently drop them.
    const implicit =
      queues.length === 0 ? defaultFactorifyConfig.queues.filter((q) => q.id !== queue.id) : [];
    toml = withTables(existingToml, [...implicit, queue].map(renderQueueBlock).join("\n\n"), eol);
  }
  return { toml, ...readFactorifyConfigToml(toml) };
};

/** The block that counts for a provider. */
const providerBlockIn = (toml: string, id: string): TomlTable | undefined =>
  scanToml(toml).tables.filter((table) => table.name === PROVIDER_TABLE && table.isListed && idOf(table) === id).at(-1);

const reading = (toml: string): { readonly toml: string } & ReadConfig => ({ toml, ...readFactorifyConfigToml(toml) });

/** Adds the [[providers]] block of a provider that was registered, unless it has one. */
export const addProviderToConfigToml = (existingToml: string, id: string): { readonly toml: string } & ReadConfig =>
  reading(providerBlockIn(existingToml, id) ? existingToml : withTables(existingToml, renderProviderBlock({ id, reserveFloorPct: null, stopAtReserve: false }), eolOf(existingToml)));

/** Sets the reserve of one provider, or with null leaves it to [provider_pacing] again. Only that line changes, or its block is added. */
export const setProviderReserveInConfigToml = (existingToml: string, id: string, reserveFloorPct: number | null): { readonly toml: string } & ReadConfig => {
  const eol = eolOf(existingToml);
  const reserve = reserveFloorPct === null ? null : RESERVE_RANGE(reserveFloorPct);
  const block = providerBlockIn(existingToml, id);
  if (!block) return reading(reserve === null ? existingToml : withTables(existingToml, renderProviderBlock({ id, reserveFloorPct: reserve, stopAtReserve: false }), eol));
  const lines = existingToml.split(/\r?\n/);
  // Of a setting that is written more than once, the last one counts.
  const written = block.settings.filter(({ key }) => key === "reserve_floor_pct");
  const counts = written.at(-1);
  if (reserve === null) {
    const gone = new Set(written.map(({ line }) => line - 1));
    return reading(lines.flatMap((line, at) => (!gone.has(at) ? [line] : at + 1 === counts?.line ? [NO_OWN_RESERVE] : [])).join(eol));
  }
  if (counts) lines.splice(counts.line - 1, 1, withValue(lines[counts.line - 1] ?? "", String(reserve)));
  else lines.splice(block.lastLine, lines[block.lastLine] === NO_OWN_RESERVE ? 1 : 0, `reserve_floor_pct = ${reserve}`);
  return reading(lines.join(eol));
};

/** Says whether a provider is still asked once only its reserve is left. Only that line changes, or its block is added. */
export const setStopAtReserveInConfigToml = (existingToml: string, id: string, stopAtReserve: boolean): { readonly toml: string } & ReadConfig => {
  const eol = eolOf(existingToml);
  const block = providerBlockIn(existingToml, id);
  const written = block?.settings.filter(({ key }) => key === "stop_at_reserve").at(-1);
  if (!written && !stopAtReserve) return reading(existingToml);
  if (!block) return reading(withTables(existingToml, renderProviderBlock({ id, reserveFloorPct: null, stopAtReserve }), eol));
  const lines = existingToml.split(/\r?\n/);
  if (written) lines.splice(written.line - 1, 1, withValue(lines[written.line - 1] ?? "", String(stopAtReserve)));
  else lines.splice(block.lastLine, 0, "stop_at_reserve = true");
  return reading(lines.join(eol));
};

/** Takes out the block of a provider that was removed. */
export const removeProviderFromConfigToml = (existingToml: string, id: string): { readonly toml: string } & ReadConfig => {
  const block = providerBlockIn(existingToml, id);
  if (!block) return reading(existingToml);
  const lines = existingToml.split(/\r?\n/);
  const rest = lines.slice(block.lastLine);
  if (rest[0] === NO_OWN_RESERVE) rest.shift();
  if (rest.length > 1 && rest[0] === "") rest.shift();
  const before = lines.slice(0, block.line - 1);
  // It stood last, so the empty line above it goes as well.
  if (rest.every((line) => line === "")) while (before.at(-1) === "") before.pop();
  return reading([...before, ...rest].join(eolOf(existingToml)));
};
