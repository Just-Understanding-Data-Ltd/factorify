import {
  defaultFactorifyConfig,
  mergeFactorifyConfig,
  type FactorifyConfig,
  type FactorifyQueueConfig,
} from "./factorify-config.ts";

const quoteToml = (value: string): string =>
  `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

const formatStringArray = (items: ReadonlyArray<string>): string =>
  `[${items.map(quoteToml).join(", ")}]`;

const renderQueueBlock = (q: FactorifyQueueConfig): string => {
  const lines = [
    "[[queues]]",
    `id = ${quoteToml(q.id)}`,
    `kind = ${quoteToml(q.kind)}`,
    `max_concurrency = ${q.maxConcurrency}`,
    `priority_policy = ${quoteToml(q.priorityPolicy)}`,
  ];
  if (q.spendCapMillicents !== null) {
    lines.push(`spend_cap_millicents = ${q.spendCapMillicents}`);
  } else {
    lines.push("# spend_cap_millicents = 2500000  # no spend cap unless set: billed spend per UTC day ($25.00) after which its runs wait");
  }
  return lines.join("\n");
};

/**
 * Renders a richly documented config.toml suitable for control-plane installation.
 * Spend caps are OFF by default.
 */
export const renderDocumentedConfigToml = (
  cfg: FactorifyConfig = defaultFactorifyConfig,
): string => {
  const spendCapLines = [
    `enforced = ${cfg.spend.enforced ? "true" : "false"}`,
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
    `move_local_files_to_r2 = ${cfg.storage.moveLocalFilesToR2 ? "true" : "false"}`,
    `local_files_max_age_days = ${cfg.storage.localFilesMaxAgeDays}`,
    "# Below this much free disk, files of closed runs move whatever their age. 0 looks at age alone.",
    `local_files_min_free_gb = ${cfg.storage.localFilesMinFreeGb}`,
    "",
    "[backups]",
    "# Needs R2: a checked copy of the database goes there this often, counted from the last one, from 5 minutes to",
    "# 10080 (a week). 0 makes none until you ask with `factorify backup-db`.",
    `every_minutes = ${cfg.backups.everyMinutes}`,
    "# Older copies are deleted, except the newest of each of the last keep_hourly hours and keep_daily days that have one.",
    `keep_hourly = ${cfg.backups.keepHourly}`,
    `keep_daily = ${cfg.backups.keepDaily}`,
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
    "# After this many identical failures in a row you get an alert, and the queue runs one at a time until a run passes.",
    `andon_consecutive_failures = ${cfg.alerts.andonConsecutiveFailures}`,
    "",
    "[workers]",
    `heartbeat_interval_sec = ${cfg.workers.heartbeatIntervalSec}`,
    `lease_reclaim_ttl_sec = ${cfg.workers.leaseReclaimTtlSec}`,
    "",
    "[provider_pacing]",
    "# Opt-in multi-provider weekly quota pacing when using multiple coding models as bandit arms.",
    `enabled = ${cfg.providerPacing.enabled ? "true" : "false"}`,
    `reserve_floor_pct = ${cfg.providerPacing.reserveFloorPct}`,
    `max_boost_multiplier = ${cfg.providerPacing.maxBoostMultiplier}`,
    `min_throttle_multiplier = ${cfg.providerPacing.minThrottleMultiplier}`,
    "",
    "[adaptive_queues]",
    "# Opt-in: each queue finds how many runs at once it can take, up to its max_concurrency. It goes up by one after",
    "# grow_after_runs good runs while full, and is multiplied by shrink_factor when a run meets a rate limit, an overload",
    "# or a lack of memory. slow_step_factor = 3 also does that when steps take three times as long as usual. It suits",
    "# factories whose steps always take about as long; 0 ignores how long they take.",
    `enabled = ${cfg.adaptiveQueues.enabled ? "true" : "false"}`,
    `grow_after_runs = ${cfg.adaptiveQueues.growAfterRuns}`,
    `shrink_factor = ${cfg.adaptiveQueues.shrinkFactor}`,
    `cooldown_sec = ${cfg.adaptiveQueues.cooldownSec}`,
    `slow_step_factor = ${cfg.adaptiveQueues.slowStepFactor}`,
    "",
    "[gepa]",
    "# Opt-in: an agent reads what went wrong in the runs of a factory that has `improve` set, and proposes better",
    "# instructions as a candidate arm. No run uses a candidate until you make it active.",
    `enabled = ${cfg.gepa.enabled ? "true" : "false"}`,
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
    "# Journal, signals, activities and spans of a closed run are pruned after this many days.",
    "# factory_events and audit_log are kept forever.",
    `closed_run_history_days = ${cfg.retention.closedRunHistoryDays}`,
    "",
    "[retry]",
    "# A retryable failure or a lost lease waits min(max_interval_sec, initial_interval_sec x backoff_coefficient^(n - 1))",
    "# before attempt n + 1; after max_attempts claims the run fails or is dead-lettered instead. 0 s retries at once.",
    `initial_interval_sec = ${cfg.retry.initialIntervalSec}`,
    `backoff_coefficient = ${cfg.retry.backoffCoefficient}`,
    `max_interval_sec = ${cfg.retry.maxIntervalSec}`,
    `max_attempts = ${cfg.retry.maxAttempts}`,
    "",
    "# Queues: new queues created via API/CLI/UI are added here automatically without a spend cap.",
    queueBlocks,
    "",
  ].join("\n");
};

/**
 * Walks a TOML fragment outside of quoted strings ("basic" strings honour backslash escapes,
 * 'literal' strings do not) and calls visit for each unquoted character.
 */
const scanUnquoted = (raw: string, visit: (ch: string, i: number) => boolean | void): void => {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw.charAt(i);
    if (quote === '"' && ch === "\\") {
      i += 1;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (visit(ch, i) === true) return;
  }
};

const stripInlineComment = (raw: string): string => {
  let cut = raw.length;
  scanUnquoted(raw, (ch, i) => {
    if (ch !== "#") return false;
    cut = i;
    return true;
  });
  return raw.slice(0, cut).trim();
};

/** Net count of unquoted '[' over ']', to tell when a multi-line array is complete. */
const bracketDepth = (raw: string): number => {
  let depth = 0;
  scanUnquoted(raw, (ch) => {
    if (ch === "[") depth += 1;
    else if (ch === "]") depth -= 1;
  });
  return depth;
};

const splitUnquotedCommas = (raw: string): ReadonlyArray<string> => {
  const parts: Array<string> = [];
  let from = 0;
  scanUnquoted(raw, (ch, i) => {
    if (ch !== ",") return;
    parts.push(raw.slice(from, i));
    from = i + 1;
  });
  parts.push(raw.slice(from));
  return parts;
};

const unquote = (p: string): string | null => {
  if (p.length >= 2 && p.startsWith('"') && p.endsWith('"')) {
    return p.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  if (p.length >= 2 && p.startsWith("'") && p.endsWith("'")) return p.slice(1, -1);
  return null;
};

const parseScalar = (raw: string): string | number | boolean | ReadonlyArray<string> | null => {
  const cleaned = stripInlineComment(raw);
  if (cleaned === "true") return true;
  if (cleaned === "false") return false;
  if (cleaned === "null" || cleaned === "") return null;
  const quoted = unquote(cleaned);
  if (quoted !== null) return quoted;
  if (cleaned.startsWith("[") && cleaned.endsWith("]")) {
    const items: Array<string> = [];
    for (const part of splitUnquotedCommas(cleaned.slice(1, -1))) {
      const p = part.trim();
      if (p.length === 0) continue;
      items.push(unquote(p) ?? p);
    }
    return items;
  }
  // TOML allows one underscore between digits (5_000_000); Number() does not.
  const digits = /^[+-]?\d+(?:_\d+)*(?:\.\d+(?:_\d+)*)?(?:[eE][+-]?\d+(?:_\d+)*)?$/.test(cleaned)
    ? cleaned.replace(/_/g, "")
    : cleaned;
  const num = Number(digits);
  return Number.isFinite(num) ? num : cleaned;
};

/** TOML ignores whitespace around a table name: `[ alerts ]` and `[[ queues ]]` are valid headers. */
const tableHeader = (
  line: string,
): { readonly array: boolean; readonly name: string } | undefined => {
  const arrayName = /^\[\[\s*([a-zA-Z0-9_.-]+)\s*\]\]$/.exec(line)?.[1];
  if (arrayName !== undefined) return { array: true, name: arrayName };
  const tableName = /^\[\s*([a-zA-Z0-9_.-]+)\s*\]$/.exec(line)?.[1];
  return tableName === undefined ? undefined : { array: false, name: tableName };
};

type TomlValue = string | number | boolean | ReadonlyArray<string> | null;
type TomlTable = Record<string, TomlValue>;

interface QueueBlock {
  readonly values: TomlTable;
  /** Index of the [[queues]] header line. */
  readonly start: number;
  /** Index after the block's last key line, so trailing comments stay with what follows. */
  end: number;
}

/** Splits config.toml into its tables and [[queues]] blocks, with each block's line range. */
const scanConfigToml = (
  tomlText: string,
): { readonly sections: Record<string, TomlTable>; readonly queues: ReadonlyArray<QueueBlock> } => {
  const sections: Record<string, TomlTable> = {};
  const queues: Array<QueueBlock> = [];
  let currentSection = "";
  let activeQueue: QueueBlock | null = null;

  const lines = tomlText.split(/\r?\n/).entries();
  for (const [index, rawLine] of lines) {
    // Comments may follow a header or a value; strip them before matching anything.
    let line = stripInlineComment(rawLine);
    if (!line) continue;
    let lastIndex = index;
    // A multi-line array continues until its brackets balance.
    const eqAt = line.indexOf("=");
    if (eqAt > 0 && line.slice(eqAt + 1).trim().startsWith("[")) {
      while (bracketDepth(line.slice(eqAt + 1)) > 0) {
        const next = lines.next();
        if (next.done) break;
        lastIndex = next.value[0];
        line = `${line} ${stripInlineComment(next.value[1])}`;
      }
    }
    if (line.startsWith("[")) {
      const header = tableHeader(line);
      if (header === undefined) {
        throw new Error(`config.toml line ${index + 1}: unrecognised table header ${line}`);
      }
      activeQueue = null;
      if (header.array) {
        // Only [[queues]] is read; keys under any other array of tables are ignored.
        currentSection = header.name === "queues" ? "queues" : "";
        if (currentSection === "queues") {
          activeQueue = { values: {}, start: index, end: index + 1 };
          queues.push(activeQueue);
        }
      } else {
        currentSection = header.name;
        sections[currentSection] ??= {};
      }
      continue;
    }
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = parseScalar(line.slice(eqIdx + 1));
    if (currentSection === "queues" && activeQueue) {
      activeQueue.values[key] = val;
      activeQueue.end = lastIndex + 1;
    } else if (currentSection) {
      const section = (sections[currentSection] ??= {});
      section[key] = val;
    }
  }
  return { sections, queues };
};

const queueId = (values: TomlTable): string | undefined => {
  const id = values["id"];
  return typeof id === "string" && id.trim().length > 0 ? id.trim() : undefined;
};

/**
 * Lightweight deterministic TOML parser for Factorify config.toml.
 * Merges parsed values cleanly over defaultFactorifyConfig. Throws on a table header it cannot
 * read, so its keys are never filed under the previous section.
 */
export const parseFactorifyConfigToml = (
  tomlText: string,
  base: FactorifyConfig = defaultFactorifyConfig,
): FactorifyConfig => {
  const { sections, queues } = scanConfigToml(tomlText);
  const cp = sections["control_plane"] ?? {};
  const st = sections["storage"] ?? {};
  const bk = sections["backups"] ?? {};
  const sp = sections["spend"] ?? {};
  const al = sections["alerts"] ?? {};
  const wk = sections["workers"] ?? {};
  const pp = sections["provider_pacing"] ?? {};
  const aq = sections["adaptive_queues"] ?? {};
  const gp = sections["gepa"] ?? {};
  const rn = sections["runs"] ?? {};
  const sc = sections["schedules"] ?? {};
  const rt = sections["retention"] ?? {};
  const ry = sections["retry"] ?? {};
  const parentClosePolicy = rn["parent_close_policy"];

  type TomlVal = TomlValue | undefined;
  const str = (v: TomlVal, fallback: string): string => (typeof v === "string" ? v : fallback);
  const num = (v: TomlVal, fallback: number): number => (typeof v === "number" ? v : fallback);
  const clampNum = (v: number, min: number, max: number): number => (Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : min);
  const numOrNull = (v: TomlVal, fallback: number | null): number | null =>
    typeof v === "number" ? v : v === null ? null : fallback;
  const bool = (v: TomlVal, fallback: boolean): boolean => (typeof v === "boolean" ? v : fallback);
  const strArr = (v: TomlVal, fallback: ReadonlyArray<string>): ReadonlyArray<string> =>
    Array.isArray(v) ? v.filter((x) => typeof x === "string") : fallback;

  const whole = (v: TomlVal, fallback: number, min: number, max: number): number => Math.floor(clampNum(num(v, fallback), min, max));
  const backupMinutes = num(bk["every_minutes"], base.backups.everyMinutes);
  const slowStepFactor = num(aq["slow_step_factor"], base.adaptiveQueues.slowStepFactor);

  // 0 s makes a requeued run claimable at once.
  const retryInitialSec = clampNum(num(ry["initial_interval_sec"], base.retry.initialIntervalSec), 0, 86_400);

  const parsedQueues: ReadonlyArray<FactorifyQueueConfig> =
    queues.length > 0
      ? queues.flatMap(({ values: q }) => {
          const id = queueId(q);
          if (id === undefined) return [];
          const priorityPolicy = q["priority_policy"];
          return [
            {
              id,
              kind: q["kind"] === "resource" ? "resource" : "intake",
              maxConcurrency: Math.max(1, num(q["max_concurrency"], 3)),
              priorityPolicy:
                priorityPolicy === "fifo" || priorityPolicy === "deadline" ? priorityPolicy : "priority",
              spendCapMillicents: numOrNull(q["spend_cap_millicents"], null),
            },
          ];
        })
      : base.queues;

  return mergeFactorifyConfig({
    controlPlane: {
      secretsEnvPath: str(cp["secrets_env_path"], base.controlPlane.secretsEnvPath),
    },
    storage: {
      workerUploadMaxMb: Math.max(1, num(st["worker_upload_max_mb"], base.storage.workerUploadMaxMb)),
      moveLocalFilesToR2: bool(st["move_local_files_to_r2"], base.storage.moveLocalFilesToR2),
      // A day at least: a run that only just closed may still be looked at or done again.
      localFilesMaxAgeDays: clampNum(num(st["local_files_max_age_days"], base.storage.localFilesMaxAgeDays), 1, 3650),
      localFilesMinFreeGb: Math.max(0, num(st["local_files_min_free_gb"], base.storage.localFilesMinFreeGb)),
    },
    backups: {
      // Each one copies and uploads the whole database, so 5 minutes is the shortest wait.
      everyMinutes: backupMinutes > 0 ? whole(backupMinutes, base.backups.everyMinutes, 5, 10_080) : 0,
      // One at least: otherwise a backup would delete itself.
      keepHourly: whole(bk["keep_hourly"], base.backups.keepHourly, 1, 8760),
      keepDaily: whole(bk["keep_daily"], base.backups.keepDaily, 1, 3650),
    },
    spend: {
      enforced: bool(sp["enforced"], base.spend.enforced),
      perRunMaxMillicents: numOrNull(sp["per_run_max_millicents"], base.spend.perRunMaxMillicents),
      dailyUtcMaxMillicents: numOrNull(sp["daily_utc_max_millicents"], base.spend.dailyUtcMaxMillicents),
      allowedBilledProviders: strArr(sp["allowed_billed_providers"], base.spend.allowedBilledProviders),
    },
    alerts: {
      fromAddress: str(al["from_address"], base.alerts.fromAddress),
      toAddress: str(al["to_address"], base.alerts.toAddress),
      dedupeCooldownMinutes: num(al["dedupe_cooldown_minutes"], base.alerts.dedupeCooldownMinutes),
      andonConsecutiveFailures: num(al["andon_consecutive_failures"], base.alerts.andonConsecutiveFailures),
    },
    workers: {
      // The worker renews its lease every 30 s, so a TTL under 60 s expires between renewals and
      // every job is reclaimed; a heartbeat of 0 would run the stale-worker reaper in a busy loop.
      heartbeatIntervalSec: clampNum(num(wk["heartbeat_interval_sec"], base.workers.heartbeatIntervalSec), 5, 300),
      leaseReclaimTtlSec: clampNum(num(wk["lease_reclaim_ttl_sec"], base.workers.leaseReclaimTtlSec), 60, 3600),
    },
    providerPacing: {
      enabled: bool(pp["enabled"], base.providerPacing.enabled),
      reserveFloorPct: num(pp["reserve_floor_pct"], base.providerPacing.reserveFloorPct),
      maxBoostMultiplier: num(pp["max_boost_multiplier"], base.providerPacing.maxBoostMultiplier),
      minThrottleMultiplier: num(pp["min_throttle_multiplier"], base.providerPacing.minThrottleMultiplier),
    },
    adaptiveQueues: {
      enabled: bool(aq["enabled"], base.adaptiveQueues.enabled),
      growAfterRuns: whole(aq["grow_after_runs"], base.adaptiveQueues.growAfterRuns, 1, 1000),
      // At 1 or above the limit would never come down.
      shrinkFactor: clampNum(num(aq["shrink_factor"], base.adaptiveQueues.shrinkFactor), 0.1, 0.9),
      cooldownSec: clampNum(num(aq["cooldown_sec"], base.adaptiveQueues.cooldownSec), 0, 86_400),
      slowStepFactor: slowStepFactor > 0 ? Math.max(1.1, slowStepFactor) : 0,
    },
    gepa: {
      enabled: bool(gp["enabled"], base.gepa.enabled),
      everyRuns: whole(gp["every_runs"], base.gepa.everyRuns, 0, 1_000_000),
      maxPerDay: whole(gp["max_per_day"], base.gepa.maxPerDay, 0, 1000),
      maxOpenCandidates: whole(gp["max_open_candidates"], base.gepa.maxOpenCandidates, 1, 100),
      maxTraces: whole(gp["max_traces"], base.gepa.maxTraces, 1, 50),
      provider: str(gp["provider"], base.gepa.provider).trim() || base.gepa.provider,
      model: str(gp["model"], base.gepa.model).trim(),
      reasoning: str(gp["reasoning"], base.gepa.reasoning).trim(),
    },
    runs: {
      maxOpenSignalsPerRun: Math.max(1, num(rn["max_open_signals_per_run"], base.runs.maxOpenSignalsPerRun)),
      signalPayloadMaxBytes: Math.max(2, num(rn["signal_payload_max_bytes"], base.runs.signalPayloadMaxBytes)),
      maxChildrenPerRun: Math.max(1, num(rn["max_children_per_run"], base.runs.maxChildrenPerRun)),
      parentClosePolicy:
        parentClosePolicy === "terminate" || parentClosePolicy === "request_cancel" || parentClosePolicy === "abandon"
          ? parentClosePolicy
          : base.runs.parentClosePolicy,
    },
    queues: parsedQueues,
    schedules: {
      catchUpWindowSec: clampNum(num(sc["catch_up_window_sec"], base.schedules.catchUpWindowSec), 60, 7 * 86_400),
    },
    retention: {
      // A day at least: a smaller window would prune the history of runs that only just closed.
      closedRunHistoryDays: clampNum(num(rt["closed_run_history_days"], base.retention.closedRunHistoryDays), 1, 3650),
    },
    retry: {
      initialIntervalSec: retryInitialSec,
      // Below 1 the wait would shrink with each attempt.
      backoffCoefficient: clampNum(num(ry["backoff_coefficient"], base.retry.backoffCoefficient), 1, 10),
      // The cap is never below the first wait.
      maxIntervalSec: clampNum(num(ry["max_interval_sec"], base.retry.maxIntervalSec), retryInitialSec, 86_400),
      maxAttempts: Math.floor(clampNum(num(ry["max_attempts"], base.retry.maxAttempts), 1, 100)),
    },
  });
};

/**
 * Adds or updates a [[queues]] entry in an existing config.toml. Only the matching [[queues]]
 * block changes (or a new block is appended), so comments, unknown keys and other tables are kept.
 */
export const upsertQueueInConfigToml = (
  existingToml: string,
  queue: FactorifyQueueConfig,
): { readonly toml: string; readonly config: FactorifyConfig } => {
  const eol = existingToml.includes("\r\n") ? "\r\n" : "\n";
  const renderBlock = (q: FactorifyQueueConfig): string => renderQueueBlock(q).split("\n").join(eol);
  const { queues } = scanConfigToml(existingToml);
  const match = queues.find((block) => queueId(block.values) === queue.id);
  let toml: string;
  if (match) {
    const lines = existingToml.split(/\r?\n/);
    toml = [...lines.slice(0, match.start), renderBlock(queue), ...lines.slice(match.end)].join(eol);
  } else {
    // With no [[queues]] block the parser falls back to the default queues; write them out
    // so adding a queue does not silently drop them.
    const implicit =
      queues.length === 0 ? defaultFactorifyConfig.queues.filter((q) => q.id !== queue.id) : [];
    const kept = existingToml.trimEnd();
    const blocks = [...implicit, queue].map(renderBlock).join(eol + eol);
    toml = `${kept.length > 0 ? kept + eol + eol : ""}${blocks}${eol}`;
  }
  return { toml, config: parseFactorifyConfigToml(toml) };
};
