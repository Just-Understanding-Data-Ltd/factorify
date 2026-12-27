import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  defaultFactorifyConfig,
  parseFactorifyConfigToml,
  renderDocumentedConfigToml,
  setProviderPacingInConfigToml,
  upsertQueueInConfigToml,
} from "./index";

describe("Factorify config.toml defaults & queue syncing", () => {
  it("defaults spend caps to OFF", () => {
    expect(defaultFactorifyConfig.spend.enforced).toBe(false);
    expect(defaultFactorifyConfig.spend.perRunMaxMillicents).toBeNull();
    expect(defaultFactorifyConfig.spend.dailyUtcMaxMillicents).toBeNull();
  });

  it("leaves provider pacing, adaptive queues, GEPA and moving local files off, by default and in files from before they existed", () => {
    for (const { providerPacing, adaptiveQueues, gepa, storage } of [defaultFactorifyConfig, parseFactorifyConfigToml("[spend]\nenforced = false\n")]) {
      expect(adaptiveQueues.slowStepFactor).toBe(0);
      expect([providerPacing.enabled, adaptiveQueues.enabled, gepa.enabled, gepa.everyRuns, storage.moveLocalFilesToR2]).toEqual([false, false, false, 0, false]);
    }
  });

  it("keeps the folder of a run that waits for a person, and sets no floor of free disk, unless config.toml says so", () => {
    for (const { storage } of [defaultFactorifyConfig, parseFactorifyConfigToml("[storage]\nmove_local_files_to_r2 = true\n")]) {
      expect([storage.runFolderMinutesAfterEnd, storage.runFolderMinutesWhileWaiting, storage.runFolderIdleDays, storage.workerLowFreeGb, storage.workerMinFreeGb]).toEqual([1440, 0, 7, 0, 0]);
    }
  });

  it("reads the opt-in features, and keeps their numbers within what works", () => {
    const read = parseFactorifyConfigToml(
      [
        "[storage]",
        "move_local_files_to_r2 = true",
        "local_files_max_age_days = 0",
        "local_files_min_free_gb = 50",
        "run_folder_minutes_after_end = 30",
        "run_folder_minutes_while_waiting = 60",
        "run_folder_idle_days = 0",
        "worker_low_free_gb = 120",
        "worker_min_free_gb = -5",
        "[adaptive_queues]",
        "enabled = true",
        "grow_after_runs = 0",
        "shrink_factor = 1",
        "slow_step_factor = 0.5",
        "[gepa]",
        "enabled = true",
        "every_runs = 25.5",
        'provider = " "',
        'model = "large"',
      ].join("\n"),
    );
    expect(read.storage).toEqual({
      workerUploadMaxMb: 2048,
      moveLocalFilesToR2: true,
      localFilesMaxAgeDays: 1,
      localFilesMinFreeGb: 50,
      runFolderMinutesAfterEnd: 30,
      runFolderMinutesWhileWaiting: 60,
      runFolderIdleDays: 1,
      workerLowFreeGb: 120,
      workerMinFreeGb: 0,
    });
    expect(read.adaptiveQueues).toEqual({ enabled: true, growAfterRuns: 1, shrinkFactor: 0.9, cooldownSec: 60, slowStepFactor: 1.1 });
    expect(read.gepa).toEqual({ ...defaultFactorifyConfig.gepa, enabled: true, everyRuns: 25, provider: "claude", model: "large" });
    expect(parseFactorifyConfigToml(renderDocumentedConfigToml(read))).toEqual(read);
  });

  it("paces providers by [provider_pacing], with a reserve that leaves something to use and multipliers on their own side of 1", () => {
    const read = (...lines: ReadonlyArray<string>) => parseFactorifyConfigToml(["[provider_pacing]", ...lines].join("\n")).providerPacing;
    const usual = { enabled: false, reserveFloorPct: 5, maxBoostMultiplier: 1.8, minThrottleMultiplier: 0.25 };
    expect([defaultFactorifyConfig.providerPacing, read()]).toEqual([usual, usual]);
    const tuned = read("enabled = true", "reserve_floor_pct = 60", "max_boost_multiplier = 3", "min_throttle_multiplier = 0.5");
    expect(tuned).toEqual({ enabled: true, reserveFloorPct: 60, maxBoostMultiplier: 3, minThrottleMultiplier: 0.5 });
    expect(read("reserve_floor_pct = 100", "max_boost_multiplier = 0.5", "min_throttle_multiplier = 0")).toEqual({
      enabled: false,
      reserveFloorPct: 95,
      maxBoostMultiplier: 1,
      minThrottleMultiplier: 0.01,
    });
    expect(read("reserve_floor_pct = -1", "max_boost_multiplier = 100", "min_throttle_multiplier = 2")).toEqual({
      enabled: false,
      reserveFloorPct: 0,
      maxBoostMultiplier: 10,
      minThrottleMultiplier: 1,
    });
    const config = { ...defaultFactorifyConfig, providerPacing: tuned };
    expect(parseFactorifyConfigToml(renderDocumentedConfigToml(config))).toEqual(config);
  });

  it("backs the database up once a day and keeps the latest 3, unless [backups] says otherwise", () => {
    const daily = { everyHours: 24, keepLatest: 3 };
    const read = (...lines: ReadonlyArray<string>) => parseFactorifyConfigToml(["[backups]", ...lines].join("\n")).backups;
    expect([defaultFactorifyConfig.backups, parseFactorifyConfigToml("").backups, read()]).toEqual([daily, daily, daily]);
    expect(read("every_hours = 6", "keep_latest = 10")).toEqual({ everyHours: 6, keepLatest: 10 });
    // 0 turns them off. A part of an hour is a short wait, not off, and the newest copy always stays.
    expect(read("every_hours = 0").everyHours).toBe(0);
    expect(read("every_hours = 0.5", "keep_latest = 0")).toEqual({ everyHours: 1, keepLatest: 1 });
    expect(read("every_hours = 999999").everyHours).toBe(168);
    const tuned = { ...defaultFactorifyConfig, backups: { everyHours: 12, keepLatest: 7 } };
    expect(parseFactorifyConfigToml(renderDocumentedConfigToml(tuned))).toEqual(tuned);
  });

  it("round-trips documented config.toml cleanly", () => {
    const toml = renderDocumentedConfigToml(defaultFactorifyConfig);
    expect(toml).toContain("enabled = false");
    expect(toml).toContain("[spend]");
    expect(toml).toContain("enforced = false");
    expect(toml).toContain("[[queues]]");

    const parsed = parseFactorifyConfigToml(toml);
    expect(parsed.spend.enforced).toBe(false);
    expect(parsed.queues[0]?.id).toBe("default");
    expect(parsed.queues[0]?.spendCapMillicents).toBeNull();
  });

  it("is what config.toml.example shows", () => {
    const example = readFileSync(new URL("../../../config.toml.example", import.meta.url), "utf8");
    expect(example).toBe(renderDocumentedConfigToml(defaultFactorifyConfig));
  });

  it("appends newly created queues without a spend cap and preserves existing settings", () => {
    const base = renderDocumentedConfigToml({
      ...defaultFactorifyConfig,
      adaptiveQueues: { ...defaultFactorifyConfig.adaptiveQueues, enabled: true },
    });
    const { toml, config } = upsertQueueInConfigToml(base, {
      id: "gpu-heavy",
      kind: "resource",
      maxConcurrency: 2,
      spendCapMillicents: null,
    });
    expect(config.adaptiveQueues.enabled).toBe(true);
    expect(config.queues.map((q) => q.id)).toEqual(["default", "gpu-heavy"]);
    expect(config.queues[1]?.spendCapMillicents).toBeNull();
    expect(toml).toContain('id = "gpu-heavy"');
    expect(toml).toContain("no spend cap");
  });

  // Creating a queue re-renders the whole file from the parsed config, so anything the
  // parser misread (a commented header, a multi-line array) was written back as the default.
  it("reads hand-written TOML: commented headers, multi-line arrays, quoted commas, literal strings", () => {
    const toml = [
      "[storage]  # uploads",
      "worker_upload_max_mb = 64",
      "",
      "[spend] # caps",
      "allowed_billed_providers = [",
      '  "elevenlabs",  # voice',
      '  "openai, us",',
      "  'local',",
      "]",
      "",
      "[alerts]",
      "to_address = 'ops@example.test'",
      "",
      "[[queues]] # first",
      'id = "morning"',
      "[[queues]]  # second",
      'id = "evening"',
    ].join("\n");
    const cfg = parseFactorifyConfigToml(toml);
    expect(cfg.storage.workerUploadMaxMb).toBe(64);
    expect(cfg.spend.allowedBilledProviders).toEqual(["elevenlabs", "openai, us", "local"]);
    expect(cfg.alerts.toAddress).toBe("ops@example.test");
    expect(cfg.queues.map((q) => q.id)).toEqual(["morning", "evening"]);

    const after = parseFactorifyConfigToml(
      upsertQueueInConfigToml(toml, {
        id: "night",
        kind: "intake",
        maxConcurrency: 3,
        spendCapMillicents: null,
      }).toml,
    );
    expect(after.storage.workerUploadMaxMb).toBe(64);
    expect(after.spend.allowedBilledProviders).toEqual(["elevenlabs", "openai, us", "local"]);
    expect(after.queues.map((q) => q.id)).toEqual(["morning", "evening", "night"]);
  });
  // Creating a queue rebuilt the whole file from the parsed config, so hand-written comments,
  // keys the parser does not read (such as ui.mobile_entry_route) and unknown tables were lost.
  it("edits only the matching [[queues]] block and keeps the rest of the file", () => {
    const toml = [
      "# my notes",
      "[control_plane]",
      'host = "0.0.0.0" # LAN',
      "",
      "[ui]",
      'mobile_entry_route = "/m"',
      "",
      "[custom]",
      'kept = "yes"',
      "",
      "[[queues]]",
      'id = "morning"',
      "max_concurrency = 5",
      "",
      "# evening runs overnight",
      "[[queues]]",
      'id = "evening"',
      'note = "unknown key"',
    ].join("\n");
    const queue = {
      kind: "intake",
      maxConcurrency: 1,
      spendCapMillicents: null,
    } as const;
    const added = upsertQueueInConfigToml(toml, { ...queue, id: "night" });
    expect(added.toml.startsWith(toml)).toBe(true);
    expect(added.config.queues.map((q) => q.id)).toEqual(["morning", "evening", "night"]);

    const replaced = upsertQueueInConfigToml(added.toml, { ...queue, id: "morning" });
    for (const kept of [
      "# my notes",
      'host = "0.0.0.0" # LAN',
      'mobile_entry_route = "/m"',
      'kept = "yes"',
      "# evening runs overnight",
      'note = "unknown key"',
    ]) {
      expect(replaced.toml).toContain(kept);
    }
    expect(replaced.toml).not.toContain("max_concurrency = 5");
    expect(replaced.config.queues).toEqual([
      { ...queue, id: "morning" },
      { id: "evening", kind: "intake", maxConcurrency: 3, spendCapMillicents: null },
      { ...queue, id: "night" },
    ]);
    expect(replaced.config).toEqual(parseFactorifyConfigToml(replaced.toml));
  });

  it("writes the same file again when a queue without a cap is saved again, and takes its comment away with the cap", () => {
    const queue = { id: "night", kind: "intake", maxConcurrency: 1, spendCapMillicents: null } as const;
    const once = upsertQueueInConfigToml("# my notes\n", queue).toml;
    expect(upsertQueueInConfigToml(once, queue).toml).toBe(once);
    // As an earlier version left it, which wrote one more each time.
    const comment = once.trimEnd().split("\n").at(-1) ?? "";
    expect(comment).toContain("# spend_cap_millicents");
    expect(upsertQueueInConfigToml(`${once}${comment}\n${comment}\n`, queue).toml).toBe(once);
    expect(upsertQueueInConfigToml(once, { ...queue, spendCapMillicents: 5 }).toml).toMatch(/max_concurrency = 1\nspend_cap_millicents = 5\n$/);
  });
  it("turns provider pacing on and off on its own line, and keeps the rest of the file", () => {
    const toml = ["# my notes", "[ provider_pacing ] # try this", "reserve_floor_pct = 20", "  enabled = false   # until January", "", "[[queues]]", 'id = "default"', ""].join("\n");
    const on = setProviderPacingInConfigToml(toml, true);
    expect(on.toml).toBe(toml.replace("enabled = false", "enabled = true"));
    expect(on.config.providerPacing).toMatchObject({ enabled: true, reserveFloorPct: 20 });
    expect(setProviderPacingInConfigToml(on.toml, false).toml).toBe(toml);
    // Saying what it says already changes nothing.
    expect(setProviderPacingInConfigToml(on.toml, true).toml).toBe(on.toml);
    const windows = setProviderPacingInConfigToml(toml.replaceAll("\n", "\r\n"), true);
    expect(windows.toml).toBe(on.toml.replaceAll("\n", "\r\n"));
  });

  it("turns provider pacing on by the line that counts when the setting is written twice or cannot be read", () => {
    const twice = ["[provider_pacing]", "enabled = false", "enabled = false"];
    expect(setProviderPacingInConfigToml(twice.join("\n"), true).toml.split("\n")).toEqual(["[provider_pacing]", "enabled = false", "enabled = true"]);
    expect(setProviderPacingInConfigToml('[provider_pacing]\nenabled = "#1 yes" # hm', true).toml).toBe("[provider_pacing]\nenabled = true # hm");
  });

  it("adds the setting to a [provider_pacing] without it, and the whole table to a file from before it", () => {
    const bare = setProviderPacingInConfigToml("[provider_pacing]\n# mine\nreserve_floor_pct = 20\n[storage]\n", true);
    expect(bare.toml).toBe("[provider_pacing]\nenabled = true\n# mine\nreserve_floor_pct = 20\n[storage]\n");
    expect(bare.config.providerPacing).toMatchObject({ enabled: true, reserveFloorPct: 20 });

    const older = "# my notes\r\n[spend]\r\nenforced = false\r\n";
    const { toml, config, warnings } = setProviderPacingInConfigToml(older, true);
    expect(toml.startsWith(`${older}\r\n[provider_pacing]\r\n# `)).toBe(true);
    expect(toml.replaceAll("\r\n", "")).not.toMatch(/[\r\n]/);
    expect(config).toEqual({ ...defaultFactorifyConfig, providerPacing: { ...defaultFactorifyConfig.providerPacing, enabled: true } });
    expect(warnings).toEqual([]);
    expect(setProviderPacingInConfigToml("", true).config.providerPacing.enabled).toBe(true);

    const raised = setProviderPacingInConfigToml("[provider_pacing]\nenabled = true\nreserve_floor_pct = 5\n", true, 20);
    expect(raised.toml).toBe("[provider_pacing]\nenabled = true\nreserve_floor_pct = 20\n");
    expect(raised.config.providerPacing).toMatchObject({ enabled: true, reserveFloorPct: 20 });
    expect(setProviderPacingInConfigToml("[provider_pacing]\nenabled = false\n", true, 120).config.providerPacing).toMatchObject({ enabled: true, reserveFloorPct: 95 });
    expect(setProviderPacingInConfigToml("", true, 20).config.providerPacing).toMatchObject({ enabled: true, reserveFloorPct: 20 });
  });

  it("writes out the implicit default queue when the file had no [[queues]] block", () => {
    const { toml, config } = upsertQueueInConfigToml("[spend]\nenforced = false\n", {
      id: "gpu",
      kind: "resource",
      maxConcurrency: 2,
      spendCapMillicents: null,
    });
    expect(toml.startsWith("[spend]\nenforced = false\n")).toBe(true);
    expect(config.queues.map((q) => q.id)).toEqual(["default", "gpu"]);
    expect(parseFactorifyConfigToml(toml).queues.map((q) => q.id)).toEqual(["default", "gpu"]);
  });
  // TOML ignores whitespace around a table name. An unmatched header was skipped, so the keys
  // under it were filed in the previous section or queue, or dropped.
  it("reads table headers written with spaces inside the brackets", () => {
    const cfg = parseFactorifyConfigToml(
      [
        "[ storage ]",
        "worker_upload_max_mb = 64",
        "[[ queues ]]",
        'id = "spaced"',
        "[ alerts ]",
        'to_address = "ops@example.test"',
      ].join("\n"),
    );
    expect(cfg.storage.workerUploadMaxMb).toBe(64);
    expect(cfg.queues.map((q) => q.id)).toEqual(["spaced"]);
    expect(cfg.alerts.toAddress).toBe("ops@example.test");
  });
  it("rejects a header it cannot read instead of filing its keys under the previous one", () => {
    expect(() =>
      parseFactorifyConfigToml('[[queues]]\nid = "a"\n["spend"]\nenforced = true\n'),
    ).toThrow(/line 3/);
    expect(() => parseFactorifyConfigToml("[storage\nr2_bucket = \"b\"\n")).toThrow(/line 1/);
  });
  // TOML allows underscores between digits (5_000_000). Number() rejects them, so the value
  // stayed a string and the spend cap silently fell back to its default: no cap at all.
  it("reads numbers written with digit separators", () => {
    const cfg = parseFactorifyConfigToml(
      "[spend]\nenforced = true\ndaily_utc_max_millicents = 5_000_000\n\n[[queues]]\nid = \"default\"\nspend_cap_millicents = 1_250_000\n",
    );
    expect(cfg.spend.dailyUtcMaxMillicents).toBe(5_000_000);
    expect(cfg.queues[0]?.spendCapMillicents).toBe(1_250_000);
  });
  // Worker timings were used unchecked: a lease TTL of 30 s or less expired between the worker's
  // 30 s renewals, so every job was reclaimed and run again (paid steps included), and a
  // heartbeat interval of 0 ran the stale-worker reaper in a busy loop.
  it("keeps worker lease and heartbeat timings in a safe range", () => {
    const low = parseFactorifyConfigToml("[workers]\nheartbeat_interval_sec = 0\nlease_reclaim_ttl_sec = 20\n");
    expect(low.workers.leaseReclaimTtlSec).toBe(60);
    expect(low.workers.heartbeatIntervalSec).toBe(5);
    const high = parseFactorifyConfigToml("[workers]\nheartbeat_interval_sec = 100000\nlease_reclaim_ttl_sec = 999999\n");
    expect(high.workers.leaseReclaimTtlSec).toBe(3600);
    expect(high.workers.heartbeatIntervalSec).toBe(300);
    const fine = parseFactorifyConfigToml("[workers]\nheartbeat_interval_sec = 15\nlease_reclaim_ttl_sec = 90\n");
    expect(fine.workers).toMatchObject({ heartbeatIntervalSec: 15, leaseReclaimTtlSec: 90 });
  });

  it("limits a worker's upload to 2 GiB unless [storage] says otherwise, and to 1 MiB at least", () => {
    expect(parseFactorifyConfigToml(renderDocumentedConfigToml()).storage.workerUploadMaxMb).toBe(2048);
    expect(parseFactorifyConfigToml("[storage]\nworker_upload_max_mb = 50\n").storage.workerUploadMaxMb).toBe(50);
    expect(parseFactorifyConfigToml("[storage]\nworker_upload_max_mb = 0\n").storage.workerUploadMaxMb).toBe(1);
  });

  it("bounds durable signals at 200 open per run and 64 KiB of payload unless [runs] says otherwise", () => {
    const otherRunDefaults = {
      maxChildrenPerRun: 100,
      parentClosePolicy: "request_cancel",
    };
    expect(defaultFactorifyConfig.runs).toEqual({ maxOpenSignalsPerRun: 200, signalPayloadMaxBytes: 65_536, ...otherRunDefaults });
    expect(parseFactorifyConfigToml(renderDocumentedConfigToml()).runs).toEqual(defaultFactorifyConfig.runs);
    const custom = parseFactorifyConfigToml("[runs]\nmax_open_signals_per_run = 50\nsignal_payload_max_bytes = 1_024\n");
    expect(custom.runs).toEqual({ maxOpenSignalsPerRun: 50, signalPayloadMaxBytes: 1024, ...otherRunDefaults });
    const zero = parseFactorifyConfigToml("[runs]\nmax_open_signals_per_run = 0\nsignal_payload_max_bytes = 0\n");
    expect(zero.runs).toEqual({ maxOpenSignalsPerRun: 1, signalPayloadMaxBytes: 2, ...otherRunDefaults });
  });

  it("bounds a run at 100 child runs unless [runs] max_children_per_run says otherwise, and at 1 at least", () => {
    expect(renderDocumentedConfigToml()).toContain("max_children_per_run = 100");
    expect(parseFactorifyConfigToml("[runs]\nmax_children_per_run = 12\n").runs.maxChildrenPerRun).toBe(12);
    expect(parseFactorifyConfigToml("[runs]\nmax_children_per_run = 0\n").runs.maxChildrenPerRun).toBe(1);
  });

  // @spec INV-DUR-026
  it("gives a child spawned without a policy request_cancel unless [runs] parent_close_policy says otherwise", () => {
    expect(defaultFactorifyConfig.runs.parentClosePolicy).toBe("request_cancel");
    expect(renderDocumentedConfigToml()).toContain('parent_close_policy = "request_cancel"');
    for (const policy of ["terminate", "request_cancel", "abandon"]) {
      const parsed = parseFactorifyConfigToml(`[runs]\nparent_close_policy = "${policy}"\n`);
      expect(parsed.runs.parentClosePolicy).toBe(policy);
      expect(parseFactorifyConfigToml(renderDocumentedConfigToml(parsed)).runs.parentClosePolicy).toBe(policy);
    }
    // An unknown policy keeps the default rather than leaving children without one.
    expect(parseFactorifyConfigToml('[runs]\nparent_close_policy = "orphan"\n').runs.parentClosePolicy).toBe(
      "request_cancel",
    );
  });

  it("defaults the schedule catch-up window to 1 h and closed-run history to 90 days, and reads overrides", () => {
    expect(defaultFactorifyConfig.schedules.catchUpWindowSec).toBe(3600);
    expect(defaultFactorifyConfig.retention.closedRunHistoryDays).toBe(90);
    const rendered = parseFactorifyConfigToml(renderDocumentedConfigToml(defaultFactorifyConfig));
    expect(rendered.schedules).toEqual({ catchUpWindowSec: 3600 });
    expect(rendered.retention).toEqual({ closedRunHistoryDays: 90 });
    const custom = parseFactorifyConfigToml("[schedules]\ncatch_up_window_sec = 900\n\n[retention]\nclosed_run_history_days = 30\n");
    expect(custom.schedules.catchUpWindowSec).toBe(900);
    expect(custom.retention.closedRunHistoryDays).toBe(30);
    const zero = parseFactorifyConfigToml("[schedules]\ncatch_up_window_sec = 0\n\n[retention]\nclosed_run_history_days = 0\n");
    expect(zero.schedules.catchUpWindowSec).toBe(60);
    expect(zero.retention.closedRunHistoryDays).toBe(1);
  });

  // @spec INV-DISPATCH-009
  it("defaults [retry] to 30 s, x2, a 10 min cap and 5 attempts, and keeps overrides in a safe range", () => {
    const defaults = { initialIntervalSec: 30, backoffCoefficient: 2, maxIntervalSec: 600, maxAttempts: 5 };
    expect(defaultFactorifyConfig.retry).toEqual(defaults);
    expect(parseFactorifyConfigToml(renderDocumentedConfigToml(defaultFactorifyConfig)).retry).toEqual(defaults);
    const custom = parseFactorifyConfigToml(
      "[retry]\ninitial_interval_sec = 10\nbackoff_coefficient = 1.5\nmax_interval_sec = 120\nmax_attempts = 8\n",
    );
    expect(custom.retry).toEqual({ initialIntervalSec: 10, backoffCoefficient: 1.5, maxIntervalSec: 120, maxAttempts: 8 });
    const unsafe = parseFactorifyConfigToml(
      "[retry]\ninitial_interval_sec = 0\nbackoff_coefficient = 0.5\nmax_interval_sec = 0\nmax_attempts = 0\n",
    );
    expect(unsafe.retry).toEqual({ initialIntervalSec: 0, backoffCoefficient: 1, maxIntervalSec: 0, maxAttempts: 1 });
    expect(parseFactorifyConfigToml("[retry]\ninitial_interval_sec = -5\n").retry.initialIntervalSec).toBe(0);
    const capBelowFirstWait = parseFactorifyConfigToml("[retry]\ninitial_interval_sec = 60\nmax_interval_sec = 5\n");
    expect(capBelowFirstWait.retry.maxIntervalSec).toBe(60);
  });
});
