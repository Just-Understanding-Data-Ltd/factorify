import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Schema } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runFactorifyCli } from "./factorify-cli";

const parseJson = Schema.decodeSync(Schema.fromJsonString(Schema.Json));

describe("Factorify Operator CLI", () => {
  const dirs: Array<string> = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("installs the bundled durable-run-config .agents skill into a target project", async () => {
    const dir = mkdtempSync(join(tmpdir(), "factorify-cli-skill-"));
    dirs.push(dir);
    const res = await runFactorifyCli(["skills", "install", "--dir", join(dir, ".agents/skills")]);
    expect(res.exitCode).toBe(0);
    const installed = join(dir, ".agents/skills/durable-run-config/SKILL.md");
    expect(existsSync(installed)).toBe(true);
    expect(readFileSync(installed, "utf8")).toContain("runConfigSha256");
  });

  it("routes queues push (CSV & JSON), runs list, and bandits decay cleanly to control plane HTTP", async () => {
    const dir = mkdtempSync(join(tmpdir(), "factorify-cli-push-"));
    dirs.push(dir);
    const csvPath = join(dir, "batch.csv");
    writeFileSync(csvPath, "title,topic\nHello,World\n");

    const calls: Array<{ url: string; method: string; contentType: string | null }> = [];
    const mockFetch = async (input: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      calls.push({ url: input, method: init.method ?? "GET", contentType: headers.get("Content-Type") });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const r1 = await runFactorifyCli(
      ["queues", "push", "--queue", "default", "--factory", "example-editorial", "--file", csvPath],
      { baseUrl: "http://cp.local:4310", fetchImpl: mockFetch },
    );
    expect(r1.exitCode).toBe(0);
    expect(calls[0]?.url).toBe("http://cp.local:4310/v1/queues/default/push-csv?factoryId=example-editorial");
    expect(calls[0]?.contentType).toBe("text/csv");

    const r2 = await runFactorifyCli(["runs", "list", "--bucket", "human-approval", "--limit", "10"], {
      baseUrl: "http://cp.local:4310",
      fetchImpl: mockFetch,
    });
    expect(r2.exitCode).toBe(0);
    expect(calls[1]?.url).toBe("http://cp.local:4310/v1/runs?bucket=human-approval&limit=10");

    const r3 = await runFactorifyCli(["bandits", "decay", "--factor", "0.95"], {
      baseUrl: "http://cp.local:4310",
      fetchImpl: mockFetch,
    });
    expect(r3.exitCode).toBe(0);
    expect(calls[2]?.url).toBe("http://cp.local:4310/v1/bandits/decay");
  });
});

describe("pnpm factorify", () => {
  const dirs: Array<string> = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  /** Records each request and answers with the status chosen for its path. */
  const recorder = (statusFor: (path: string) => number = () => 200) => {
    const calls: Array<{ readonly method: string; readonly path: string }> = [];
    const fetchImpl = async (input: string, init: RequestInit) => {
      const path = new URL(input).pathname;
      calls.push({ method: init.method ?? "GET", path });
      return new Response(JSON.stringify({ ok: true }), { status: statusFor(path) });
    };
    return { calls, fetchImpl, baseUrl: "http://cp.local:4310" };
  };

  // The root script ran an older, separate CLI that matched every 'runs <anything>' as a
  // list, printed usage with exit 0 for unknown commands and never checked HTTP status, so
  // 'pnpm factorify runs resume ...' or a failed backup looked like success.
  it("runs the operator CLI", () => {
    const pkg = Schema.decodeUnknownSync(
      Schema.fromJsonString(Schema.Struct({ scripts: Schema.Record(Schema.String, Schema.String) })),
    )(readFileSync(join(__dirname, "../../../package.json"), "utf8"));
    expect(pkg.scripts["factorify"]).toContain("apps/cli/src/factorify-cli.ts");
  });

  it("keeps the older commands: status, backup-db, bare groups and push-csv", async () => {
    const r = recorder();
    expect((await runFactorifyCli(["status"], r)).exitCode).toBe(0);
    expect(r.calls.map((c) => c.path)).toEqual(["/health", "/v1/workers", "/v1/queues"]);

    expect((await runFactorifyCli(["backup-db"], r)).exitCode).toBe(0);
    expect(r.calls.at(-1)).toEqual({ method: "POST", path: "/v1/admin/backup-db" });

    for (const group of ["queues", "workers", "runs"]) {
      expect((await runFactorifyCli([group], r)).exitCode).toBe(0);
    }
    expect(r.calls.slice(-3).map((c) => c.path)).toEqual(["/v1/queues", "/v1/workers", "/v1/runs"]);

    const dir = mkdtempSync(join(tmpdir(), "factorify-cli-csv-"));
    dirs.push(dir);
    const csv = join(dir, "batch.csv");
    writeFileSync(csv, "title,topic\nHello,World\n");
    expect((await runFactorifyCli(["queues", "push-csv", csv, "morning", "example-short"], r)).exitCode).toBe(0);
    expect(r.calls.at(-1)).toEqual({ method: "POST", path: "/v1/queues/morning/push-csv" });

    // The positional form dropped only the flag names, so a flag's value shifted into the queue
    // slot: "push-csv batch.csv --factory example-short" pushed onto a new queue "example-short".
    expect((await runFactorifyCli(["queues", "push-csv", csv, "--factory", "example-short"], r)).exitCode).toBe(0);
    expect(r.calls.at(-1)).toEqual({ method: "POST", path: "/v1/queues/default/push-csv" });
    expect((await runFactorifyCli(["queues", "push-csv", "--file", csv, "--factory", "example-short"], r)).exitCode).toBe(0);
    expect(r.calls.at(-1)).toEqual({ method: "POST", path: "/v1/queues/default/push-csv" });
  });

  it("exits 1 when the control plane refuses, and 2 for an unknown command", async () => {
    const r = recorder((path) => (path === "/v1/admin/backup-db" ? 409 : path === "/health" ? 500 : 200));
    expect((await runFactorifyCli(["backup-db"], r)).exitCode).toBe(1);
    expect((await runFactorifyCli(["status"], r)).exitCode).toBe(1);
    expect((await runFactorifyCli(["runs", "resum", "run_1"], r)).exitCode).toBe(2);
  });

  it("lists and shows bundled skills", async () => {
    const dir = mkdtempSync(join(tmpdir(), "factorify-cli-skills-"));
    dirs.push(dir);
    mkdirSync(join(dir, "zeta"));
    mkdirSync(join(dir, "alpha"));
    writeFileSync(join(dir, "alpha", "SKILL.md"), "# Alpha skill\n");
    const list = await runFactorifyCli(["skills", "--dir", dir]);
    expect(list.exitCode).toBe(0);
    expect(list.stdout).toContain("alpha, zeta");
    const show = await runFactorifyCli(["skills", "show", "alpha", "--dir", dir]);
    expect(show.stdout).toContain("# Alpha skill");
    expect((await runFactorifyCli(["skills", "show", "missing", "--dir", dir])).exitCode).toBe(1);
  });

  it("reads FACTORIFY_CONTROL_PLANE_URL, as the older CLI and the worker do", async () => {
    vi.stubEnv("FACTORIFY_URL", "");
    vi.stubEnv("FACTORIFY_CONTROL_PLANE_URL", "http://hosting.example:4310/");
    const urls: Array<string> = [];
    const fetchImpl = async (input: string) => {
      urls.push(input);
      return new Response("{}", { status: 200 });
    };
    await runFactorifyCli(["health"], { fetchImpl });
    expect(urls).toEqual(["http://hosting.example:4310/health"]);
  });

  /** Records each request body so a test can check exactly what reached the control plane. */
  const bodyRecorder = () => {
    const bodies: Array<{ readonly path: string; readonly body: string }> = [];
    const fetchImpl = async (input: string, init: RequestInit) => {
      bodies.push({ path: new URL(input).pathname, body: String(init.body ?? "") });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    const firstBody = () => parseJson(bodies[0]?.body ?? "");
    return { bodies, firstBody, fetchImpl, baseUrl: "http://cp.local:4310" };
  };

  // 'bandits decay --factory example-short' decayed every factory's arms (the flag was
  // never sent), and '--factor 0,9' quietly became 0.95.
  it("bandits decay sends --factory and refuses a factor it cannot use", async () => {
    const r = bodyRecorder();
    const ok = await runFactorifyCli(["bandits", "decay", "--factory", "example-short", "--factor", "0.9"], r);
    expect(ok.exitCode).toBe(0);
    expect(r.firstBody()).toEqual({ factoryId: "example-short", decayFactor: 0.9 });

    for (const bad of ["0,9", "abc", "1.5", "0.2"]) {
      const res = await runFactorifyCli(["bandits", "decay", "--factor", bad], r);
      expect(res.exitCode).toBe(2);
    }
    expect(r.bodies).toHaveLength(1);
  });

  // A JSON items file carrying its own factoryId silently won over the --factory flag.
  it("queues push sends the --factory flag even when the JSON file names another factory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "factorify-cli-json-"));
    dirs.push(dir);
    const file = join(dir, "items.json");
    writeFileSync(file, JSON.stringify({ factoryId: "example-editorial", items: [{ title: "Rivers", payloadJson: "{}" }] }));
    const r = bodyRecorder();
    const res = await runFactorifyCli(["queues", "push", "--queue", "morning", "--factory", "example-short", "--file", file], r);
    expect(res.exitCode).toBe(0);
    expect(r.firstBody()).toMatchObject({ factoryId: "example-short" });
  });

  it("runs resume carries on where the run failed, or goes back to the step --from names", async () => {
    const r = bodyRecorder();
    expect((await runFactorifyCli(["runs", "resume", "run_1"], r)).exitCode).toBe(0);
    expect((await runFactorifyCli(["runs", "resume", "run_1", "--from", "draft"], r)).exitCode).toBe(0);
    expect(r.bodies.map(({ path, body }) => [path, parseJson(body)])).toEqual([
      ["/v1/runs/run_1/resume", { invalidateDownstream: true }],
      ["/v1/runs/run_1/resume", { fromStage: "draft", invalidateDownstream: true }],
    ]);

    expect((await runFactorifyCli(["runs", "resume", "run_1", "--from"], r)).exitCode).toBe(2);
    expect(r.bodies).toHaveLength(2);
  });

  // 'bandits decay --factory=example-short' read no factory and decayed every factory.
  it("accepts --flag=value, and refuses a scoping flag with no value", async () => {
    const r = bodyRecorder();
    const ok = await runFactorifyCli(["bandits", "decay", "--factory=example-short", "--factor=0.9"], r);
    expect(ok.exitCode).toBe(0);
    expect(r.firstBody()).toEqual({ factoryId: "example-short", decayFactor: 0.9 });

    const bare = await runFactorifyCli(["bandits", "decay", "--factory"], r);
    expect(bare.exitCode).toBe(2);
    expect(r.bodies).toHaveLength(1);
  });
});

// push-csv read positionals by fixed slot even when a flag filled that slot, so
// `push-csv b.csv --queue morning example-short` dropped the factory (example-editorial was
// used) and `push-csv --file b.csv morning` dropped the queue, both exiting 0. A CSV file
// without a .csv name was parsed as JSON.
describe("queues push-csv arguments", () => {
  const dirs: Array<string> = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const run = async (args: ReadonlyArray<string>) => {
    const dir = mkdtempSync(join(tmpdir(), "factorify-cli-csv-"));
    dirs.push(dir);
    writeFileSync(join(dir, "b.csv"), "title\nHello\n");
    writeFileSync(join(dir, "b.txt"), "title\nHello\n");
    const urls: Array<string> = [];
    const fetchImpl = async (input: string) => {
      urls.push(input);
      return new Response("{}", { status: 200 });
    };
    const res = await runFactorifyCli(
      args.map((a) => a.replace("{dir}", dir)),
      { baseUrl: "http://cp.local", fetchImpl },
    );
    return { res, urls };
  };

  it("fills the slots no flag covered, in order", async () => {
    const a = await run(["queues", "push-csv", "{dir}/b.csv", "--queue", "morning", "example-short"]);
    expect(a.urls).toEqual(["http://cp.local/v1/queues/morning/push-csv?factoryId=example-short"]);
    const b = await run(["queues", "push-csv", "--file", "{dir}/b.csv", "morning"]);
    expect(b.urls).toEqual(["http://cp.local/v1/queues/morning/push-csv?factoryId=example-editorial"]);
    const c = await run(["queues", "push-csv", "{dir}/b.csv", "morning", "example-short"]);
    expect(c.urls).toEqual(["http://cp.local/v1/queues/morning/push-csv?factoryId=example-short"]);
  });

  it("refuses leftover positionals instead of ignoring them", async () => {
    const r = await run(["queues", "push-csv", "{dir}/b.csv", "--queue", "q", "--factory", "f", "extra"]);
    expect(r.res.exitCode).toBe(2);
    expect(r.urls).toEqual([]);
  });

  it("treats push-csv input as CSV whatever the file is called", async () => {
    const r = await run(["queues", "push-csv", "{dir}/b.txt", "morning", "example-short"]);
    expect(r.res.exitCode).toBe(0);
    expect(r.urls).toEqual(["http://cp.local/v1/queues/morning/push-csv?factoryId=example-short"]);
  });
});

// events list forwarded only --type and --run, and runs list only --bucket and --limit, so
// neither could page past the first page and `events list --limit 500` silently returned 50.
describe("list paging flags", () => {
  const call = async (args: ReadonlyArray<string>) => {
    const urls: Array<string> = [];
    const fetchImpl = async (input: string) => {
      urls.push(input);
      return new Response("{}", { status: 200 });
    };
    await runFactorifyCli(args, { baseUrl: "http://cp.local", fetchImpl });
    return urls[0];
  };
  it("events list forwards limit, cursor, factory and worker", async () => {
    expect(await call(["events", "list", "--run", "r1", "--limit", "200", "--cursor", "c9", "--factory", "f1", "--worker", "w1"])).toBe(
      "http://cp.local/v1/events/log?runId=r1&factoryId=f1&workerId=w1&cursor=c9&limit=200",
    );
  });
  it("runs list forwards cursor, status and factory", async () => {
    expect(await call(["runs", "list", "--status", "failed", "--factory", "f1", "--cursor", "c2", "--limit", "20"])).toBe(
      "http://cp.local/v1/runs?status=failed&factoryId=f1&cursor=c2&limit=20",
    );
  });
});

// Every call had a 30 s timeout, including backup-db, which runs VACUUM INTO, an integrity
// check and an R2 upload inside the request. A slow backup reported failure while it carried
// on, and a retry then got "backup already in progress".
describe("backup-db timeout", () => {
  it("waits longer than the 30 s used for ordinary calls", async () => {
    let timeoutMs = 0;
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      timeoutMs = ms;
      return realTimeout(ms);
    });
    try {
      const fetchImpl = async () => new Response("{}", { status: 200 });
      await runFactorifyCli(["backup-db"], { baseUrl: "http://cp.local", fetchImpl });
      expect(timeoutMs).toBeGreaterThanOrEqual(10 * 60_000);
    } finally {
      spy.mockRestore();
    }
  });
});

// Re-running skills install replaced an edited SKILL.md without a word and reported ok.
describe("skills install over an edited copy", () => {
  const dirs: Array<string> = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  it("keeps local edits unless --force is given", async () => {
    const dir = mkdtempSync(join(tmpdir(), "factorify-cli-skill-edit-"));
    dirs.push(dir);
    const skillsDir = join(dir, ".agents/skills");
    const installed = join(skillsDir, "durable-run-config/SKILL.md");
    expect((await runFactorifyCli(["skills", "install", "--dir", skillsDir])).exitCode).toBe(0);
    expect((await runFactorifyCli(["skills", "install", "--dir", skillsDir])).exitCode).toBe(0);

    writeFileSync(installed, "my local notes\n");
    const refused = await runFactorifyCli(["skills", "install", "--dir", skillsDir]);
    expect(refused.exitCode).toBe(2);
    expect(refused.stderr).toContain("--force");
    expect(readFileSync(installed, "utf8")).toBe("my local notes\n");

    const forced = await runFactorifyCli(["skills", "install", "--dir", skillsDir, "--force"]);
    expect(forced.exitCode).toBe(0);
    expect(readFileSync(installed, "utf8")).toContain("runConfigSha256");
  });
});

describe("factorify cp", () => {
  /** Records method, URL, headers and body of each request, answering 200 with `{ ok: true }`. */
  const recorder = () => {
    const sent: Array<{ readonly method: string; readonly url: string; readonly auth: string | null; readonly body: string }> = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      sent.push({
        method: init.method ?? "GET",
        url,
        auth: new Headers(init.headers).get("authorization"),
        body: typeof init.body === "string" ? init.body : "",
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    return { sent, fetchImpl, baseUrl: "http://cp.local", bearerToken: "tok" };
  };

  it("lists every use case in the catalog", async () => {
    const res = await runFactorifyCli(["cp", "list"]);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toMatch(/^schedules\.list +GET \/v1\/schedules +/m);
    expect(res.stdout).toMatch(/^webhooks\.ingest +POST \/v1\/webhooks\/:triggerId\/ingest +/m);
    const json = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.Struct({ id: Schema.String }))))(
      (await runFactorifyCli(["cp", "list", "--json"])).stdout,
    );
    expect(json.map((entry) => entry.id)).toContain("bandits.decay");
  });

  it("calls any use case from flags and --json, with the worker token", async () => {
    const r = recorder();
    expect((await runFactorifyCli(["cp", "schedules.get", "--scheduleId", "sch 1"], r)).exitCode).toBe(0);
    expect(r.sent[0]).toEqual({ method: "GET", url: "http://cp.local/v1/schedules/sch%201", auth: "Bearer tok", body: "" });

    expect((await runFactorifyCli(["cp", "runs.list", "--factoryId=f1", "--limit", "5"], r)).exitCode).toBe(0);
    expect(r.sent[1]?.url).toBe("http://cp.local/v1/runs?factoryId=f1&limit=5");

    const decay = await runFactorifyCli(["cp", "bandits.decay", "--json", '{"decayFactor":0.9}', "--factoryId", "f1"], r);
    expect(decay.exitCode).toBe(0);
    expect(decay.stdout).toBe('{"ok":true}\n');
    expect(r.sent[2]).toMatchObject({ method: "POST", url: "http://cp.local/v1/bandits/decay" });
    expect(parseJson(r.sent[2]?.body ?? "")).toEqual({ decayFactor: 0.9, factoryId: "f1" });
  });

  it("answers input the control plane would refuse as it would, without sending it", async () => {
    const r = recorder();
    const res = await runFactorifyCli(["cp", "bandits.decay", "--decayFactor", "0.9"], r);
    expect(res.exitCode).toBe(1);
    expect(Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ error: Schema.String, code: Schema.String })))(res.stdout))
      .toMatchObject({ code: "bad_request" });
    expect(res.stdout).toContain("bandits.decay: ");
    expect(r.sent).toEqual([]);
  });

  it("exits 2 for an unknown use case or a flag without a value", async () => {
    const r = recorder();
    for (const args of [["cp"], ["cp", "schedules.nope"], ["cp", "schedules.get", "--scheduleId"], ["cp", "runs.list", "--json", "[1]"]]) {
      expect((await runFactorifyCli(args, r)).exitCode, args.join(" ")).toBe(2);
    }
    expect(r.sent).toEqual([]);
  });
});
