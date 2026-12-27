import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { NOBODY } from "./config-toml";
import { defaultFactorifyConfig, parseFactorifyConfigToml, readFactorifyConfigToml, renderDocumentedConfigToml } from "./index";

const warnings = (...lines: ReadonlyArray<string>) =>
  readFactorifyConfigToml(lines.join("\n")).warnings.map(({ line, message }) => `${line}: ${message}`);

describe("what config.toml says that does nothing", () => {
  it("has nothing to say about what the control plane writes itself, nor about config.toml.example", () => {
    const everySetting = parseFactorifyConfigToml(
      [
        "[spend]",
        "enforced = true",
        "per_run_max_millicents = 25000",
        "daily_utc_max_millicents = 5_000_000",
        'allowed_billed_providers = ["elevenlabs"]',
        "[[queues]]",
        'id = "gpu"',
        'kind = "resource"',
        "spend_cap_millicents = 10",
        "[[machines]]",
        'name = "builder"',
        'ssh = "someone@builder"',
        'folder = "~/factorify"',
        'verticals = ["my-work"]',
      ].join("\n"),
    );
    for (const config of [defaultFactorifyConfig, everySetting]) {
      expect(readFactorifyConfigToml(renderDocumentedConfigToml(config))).toMatchObject({ config, warnings: [] });
    }
    const example = readFileSync(new URL("../../../config.toml.example", import.meta.url), "utf8");
    expect(readFactorifyConfigToml(example).warnings).toEqual([]);
  });

  it("has nothing to say about the priority policy that every older file names", () => {
    const older = ["[[queues]]", 'id = "gpu"', 'priority_policy = "priority"'];
    expect(warnings(...older)).toEqual([]);
    expect(readFactorifyConfigToml(older.join("\n")).config.queues).toEqual([
      { id: "gpu", kind: "intake", maxConcurrency: 3, spendCapMillicents: null },
    ]);
  });

  it("names the settings and tables nothing reads, with their lines", () => {
    expect(
      warnings(
        "# notes",
        "[storage]",
        "worker_upload_max_mb = 64",
        "worker_upload_max = 64 # misspelt",
        "",
        "[custom]",
        'one = "1"',
        "two = 2",
        "[empty]",
        "[[queues]]",
        'id = "default"',
        "concurrency = 4",
      ),
    ).toEqual([
      "4: storage.worker_upload_max does nothing: there is no such setting.",
      "6: [custom] and what is under it do nothing: there is no such table.",
      "9: [empty] does nothing: there is no such table.",
      "12: queues.concurrency does nothing: there is no such setting.",
    ]);
  });

  it("says what does the work now of a setting that once did something", () => {
    const gone: ReadonlyArray<readonly [table: string, key: string, now: string]> = [
      ["control_plane", "host", "FACTORIFY_BIND_HOST"],
      ["control_plane", "port", "FACTORIFY_PORT"],
      ["control_plane", "sqlite_path", "FACTORIFY_SQLITE_PATH"],
      ["control_plane", "auth_mode", "FACTORIFY_OPERATOR_TOKEN"],
      ["storage", "r2_account_id", "R2_ACCOUNT_ID"],
      ["storage", "r2_bucket", "R2_BUCKET"],
      ["storage", "r2_secret_ref_prefix", "R2_SECRET_ACCESS_KEY"],
      ["storage", "evict_intermediate_after_run", "run_folder_idle_days"],
      ["storage", "r2_backup_required", "only when R2_ACCOUNT_ID"],
      ["storage", "local_final_min_free_gb", "local_files_min_free_gb"],
      ["storage", "local_final_max_age_days", "local_files_max_age_days"],
      ["enrichment", "enabled", "a step of a workflow"],
      ["enrichment", "auto_probe_media", "always measured"],
      ["enrichment", "worker_capabilities", "FACTORIFY_QUEUES"],
      ["enrichment", "default_enricher_ids", "a step of a workflow"],
      ["spend", "oauth_reserve_floor_pct", "[provider_pacing] reserve_floor_pct"],
      ["workers", "primary_agent_bridge_host", "FACTORIFY_QUEUES"],
      ["optimizer", "auto_trigger_enabled", "[gepa] enabled"],
      ["optimizer", "auto_trigger_every_runs", "[gepa] every_runs"],
      ["optimizer", "max_cash_usd_per_cycle", "[gepa] max_per_day"],
      ["ui", "mobile_entry_route", "Nothing replaced it"],
      ["ui", "desktop_entry_route", "Nothing replaced it"],
      ["ui", "default_unannotated_only", "Nothing replaced it"],
    ];
    for (const [table, key, now] of gone) {
      const [warning, ...others] = readFactorifyConfigToml(`[${table}]\n${key} = true\n`).warnings;
      expect(others).toEqual([]);
      expect(warning).toMatchObject({ line: 2, setting: `${table}.${key}` });
      expect(warning?.message).toContain(`${table}.${key} does nothing any more.`);
      expect(warning?.message).toContain(now);
    }
  });

  // @spec INV-DISPATCH-072
  it("reads a spend limit that is written in quotes, and one provider in place of a list", () => {
    const read = (enforced: string) =>
      readFactorifyConfigToml(
        [
          "[spend]",
          `enforced = "${enforced}"`,
          'per_run_max_millicents = "25000"',
          "daily_utc_max_millicents = '5_000_000'",
          'allowed_billed_providers = "elevenlabs"',
          "[[queues]]",
          'id = "gpu"',
          'spend_cap_millicents = "10"',
        ].join("\n"),
      );
    const { config, warnings: said } = read("true");
    expect(said).toEqual([]);
    expect(config.spend).toEqual({ enforced: true, perRunMaxMillicents: 25_000, dailyUtcMaxMillicents: 5_000_000, allowedBilledProviders: ["elevenlabs"] });
    expect(config.queues[0]?.spendCapMillicents).toBe(10);
    expect(read("false").config.spend.enforced).toBe(false);
  });

  // @spec INV-DISPATCH-072
  it("lets nothing be bought while a spend limit cannot be read, and says so", () => {
    const toml = [
      "[spend]",
      "enforced = on",
      'per_run_max_millicents = "$0.25"',
      "daily_utc_max_millicents = true",
      'allowed_billed_providers = "elevenlabs, fal"',
      "[[queues]]",
      'id = "gpu"',
      'spend_cap_millicents = "ten"',
    ];
    expect(warnings(...toml)).toEqual([
      '2: spend.enforced must be true or false, not "on", so the spend limits are on.',
      '3: spend.per_run_max_millicents must be a number, not "$0.25", so it counts as 0: nothing may be bought.',
      "4: spend.daily_utc_max_millicents must be a number, not true, so it counts as 0: nothing may be bought.",
      '5: spend.allowed_billed_providers must be a list in brackets, not "elevenlabs, fal", so no provider may be paid.',
      '8: queues.spend_cap_millicents must be a number, not "ten", so it counts as 0: nothing may be bought.',
    ]);
    const { config } = readFactorifyConfigToml(toml.join("\n"));
    expect(config.spend).toEqual({ enforced: true, perRunMaxMillicents: 0, dailyUtcMaxMillicents: 0, allowedBilledProviders: [NOBODY] });
    expect(config.queues[0]?.spendCapMillicents).toBe(0);
  });

  // @spec INV-DISPATCH-072
  it("allows nobody when the list of providers is not closed, and anyone when it is empty", () => {
    const allowed = (list: string) => readFactorifyConfigToml(`[spend]\nallowed_billed_providers = ${list}\n`).config.spend.allowedBilledProviders;
    expect(allowed('["elevenlabs"')).toEqual([NOBODY]);
    expect(allowed('""')).toEqual([NOBODY]);
    expect(allowed("[]")).toEqual([]);
  });

  it("says what is used in place of a value it cannot use", () => {
    const toml = [
      "[spend]",
      'enforced = "yes"',
      'daily_utc_max_millicents = "5000000"',
      'allowed_billed_providers = "elevenlabs"',
      "[alerts]",
      "to_address = 5",
      "[workers]",
      "lease_reclaim_ttl_sec = 20",
      "heartbeat_interval_sec =",
      "[adaptive_queues]",
      "grow_after_runs = 2.5",
      "slow_step_factor = 0.5",
      "[runs]",
      'parent_close_policy = "orphan"',
      "[gepa]",
      'provider = " "',
      "[[queues]]",
      'id = "gpu"',
      'max_concurrency = "3"',
      'kind = "gpu"',
      'priority_policy = "random"',
      "[[queues]]",
      'id = "ordered"',
      'priority_policy = "fifo"',
    ];
    expect(warnings(...toml)).toEqual([
      '2: spend.enforced must be true or false, not "yes", so the spend limits are on.',
      '6: alerts.to_address must be text in quotes, not 5, so "" is used.',
      "8: workers.lease_reclaim_ttl_sec cannot be 20, so 60 is used.",
      "9: workers.heartbeat_interval_sec has no value, so 15 is used.",
      "11: adaptive_queues.grow_after_runs cannot be 2.5, so 2 is used.",
      "12: adaptive_queues.slow_step_factor cannot be 0.5, so 1.1 is used.",
      '14: runs.parent_close_policy must be "terminate", "request_cancel" or "abandon", not "orphan", so "request_cancel" is used.',
      '16: gepa.provider cannot be " ", so "claude" is used.',
      '19: queues.max_concurrency must be a number, not "3", so 3 is used.',
      '20: queues.kind must be "intake" or "resource", not "gpu", so "intake" is used.',
      '21: queues.priority_policy must be "fifo", "priority" or "deadline", not "random", so "priority" is used.',
      '24: queues.priority_policy = "fifo" does nothing: runs of every queue go by their priority, and then by age.',
    ]);
    const { config } = readFactorifyConfigToml(toml.join("\n"));
    expect(config.workers.leaseReclaimTtlSec).toBe(60);
    expect(config.spend).toEqual({ ...defaultFactorifyConfig.spend, enforced: true, dailyUtcMaxMillicents: 5_000_000, allowedBilledProviders: ["elevenlabs"] });
    expect(config.queues[0]).toEqual({ id: "gpu", kind: "intake", maxConcurrency: 3, spendCapMillicents: null });
  });

  it("names a number that a setting cannot be, and leaves one alone that means something, such as 0", () => {
    const impossible = [
      "[spend]",
      "per_run_max_millicents = -5",
      "daily_utc_max_millicents = 2.5",
      "[alerts]",
      "dedupe_cooldown_minutes = -1",
      "andon_consecutive_failures = 0",
      "[backups]",
      "every_hours = -1",
      "[[queues]]",
      'id = "gpu"',
      "spend_cap_millicents = -1",
    ];
    expect(warnings(...impossible)).toEqual([
      "2: spend.per_run_max_millicents cannot be -5, so 0 is used.",
      "3: spend.daily_utc_max_millicents cannot be 2.5, so 2 is used.",
      "5: alerts.dedupe_cooldown_minutes cannot be -1, so 0 is used.",
      "6: alerts.andon_consecutive_failures cannot be 0, so 1 is used.",
      "8: backups.every_hours cannot be -1, so 0 is used.",
      "11: queues.spend_cap_millicents cannot be -1, so 0 is used.",
    ]);
    const zeros = ["[spend]", "per_run_max_millicents = 0", "[alerts]", "dedupe_cooldown_minutes = 0", "[backups]", "every_hours = 0", "[gepa]", "every_runs = 0", "[adaptive_queues]", "slow_step_factor = 0"];
    expect(warnings(...zeros)).toEqual([]);
    expect(readFactorifyConfigToml(zeros.join("\n")).config).toMatchObject({ spend: { perRunMaxMillicents: 0 }, alerts: { dedupeCooldownMinutes: 0 }, backups: { everyHours: 0 } });
  });

  it("notices what is in the wrong place, there twice, or no setting at all", () => {
    expect(
      warnings(
        'secrets_env_path = "early"',
        "[retry]",
        "max_attempts = 3",
        "max_attempts = 4",
        "just some words",
        "[queues]",
        'id = "lost"',
        "[[spend]]",
        "enforced = true",
        "[[queues]]",
        "max_concurrency = 2",
        "[[machines]]",
        'name = "builder"',
        'folder = "~/factorify"',
      ),
    ).toEqual([
      "1: secrets_env_path does nothing: it stands above the first table.",
      "3: retry.max_attempts is set again on line 4, which counts.",
      '5: "just some words" does nothing: a setting is written as name = value.',
      "6: [queues] and what is under it do nothing: write [[queues]].",
      "8: [[spend]] and what is under it do nothing: write [spend].",
      '10: This [[queues]] does nothing without id = "...".',
      '12: This [[machines]] does nothing without ssh = "...".',
    ]);
  });
});
