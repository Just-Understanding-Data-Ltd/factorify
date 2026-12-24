import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { controlPlaneCatalog } from "@factorify/application/control-plane/catalog";
import { Schema } from "effect";
import { describe, expect, it, vi } from "vitest";
import { parseJson, tempDir } from "@factorify/testing/testing";
import { runFactorifyCli } from "./factorify-cli";

/** A control plane that answers everything with the status chosen for its path, and keeps what it was sent. */
const recorder = (statusFor: (path: string) => number = () => 200) => {
  const sent: Array<{ readonly method: string; readonly url: string; readonly path: string; readonly headers: Headers; readonly body: string }> = [];
  const fetchImpl = async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    sent.push({ method: init.method ?? "GET", url, path, headers: new Headers(init.headers), body: typeof init.body === "string" ? init.body : "" });
    return new Response(JSON.stringify({ ok: true }), { status: statusFor(path) });
  };
  return { sent, fetchImpl, baseUrl: "http://cp.local" };
};

describe("Factorify Operator CLI", () => {
  it("routes queues push (CSV & JSON), runs list, and bandits decay cleanly to control plane HTTP", async () => {
    const dir = tempDir();
    const csvPath = join(dir, "batch.csv");
    writeFileSync(csvPath, "title,topic\nHello,World\n");

    const r = recorder();

    const r1 = await runFactorifyCli(
      ["queues", "push", "--queue", "default", "--factory", "example-editorial", "--file", csvPath],
      r,
    );
    expect(r1.exitCode).toBe(0);
    expect(r.sent[0]?.url).toBe("http://cp.local/v1/queues/default/push-csv?factoryId=example-editorial");
    expect(r.sent[0]?.headers.get("content-type")).toBe("text/csv");

    const r2 = await runFactorifyCli(["runs", "list", "--bucket", "human-approval", "--limit", "10"], r);
    expect(r2.exitCode).toBe(0);
    expect(r.sent[1]?.url).toBe("http://cp.local/v1/runs?bucket=human-approval&limit=10");

    const r3 = await runFactorifyCli(["bandits", "decay", "--factor", "0.95"], r);
    expect(r3.exitCode).toBe(0);
    expect(r.sent[2]?.url).toBe("http://cp.local/v1/bandits/decay");
  });
});

describe("pnpm factorify", () => {
  it("runs the operator CLI", () => {
    const pkg = Schema.decodeUnknownSync(
      Schema.fromJsonString(Schema.Struct({ scripts: Schema.Record(Schema.String, Schema.String) })),
    )(readFileSync(join(__dirname, "../../../package.json"), "utf8"));
    expect(pkg.scripts["factorify"]).toContain("apps/cli/src/factorify-cli.ts");
  });

  it("keeps the older commands: status, backup-db, bare groups and push-csv", async () => {
    const r = recorder();
    expect((await runFactorifyCli(["status", "--json"], r)).exitCode).toBe(0);
    expect(r.sent.map((c) => c.path)).toEqual(["/health", "/v1/workers", "/v1/queues"]);

    expect((await runFactorifyCli(["backup-db"], r)).exitCode).toBe(0);
    expect(r.sent.at(-1)).toMatchObject({ method: "POST", path: "/v1/admin/backup-db" });

    for (const group of ["queues", "workers", "runs"]) {
      expect((await runFactorifyCli([group], r)).exitCode).toBe(0);
    }
    expect(r.sent.slice(-3).map((c) => c.path)).toEqual(["/v1/queues", "/v1/workers", "/v1/runs"]);

    const dir = tempDir();
    const csv = join(dir, "batch.csv");
    writeFileSync(csv, "title,topic\nHello,World\n");
    expect((await runFactorifyCli(["queues", "push-csv", csv, "morning", "example-short"], r)).exitCode).toBe(0);
    expect(r.sent.at(-1)).toMatchObject({ method: "POST", path: "/v1/queues/morning/push-csv" });

    // A flag's value is not a positional one.
    expect((await runFactorifyCli(["queues", "push-csv", csv, "--factory", "example-short"], r)).exitCode).toBe(0);
    expect(r.sent.at(-1)).toMatchObject({ method: "POST", path: "/v1/queues/default/push-csv" });
    expect((await runFactorifyCli(["queues", "push-csv", "--file", csv, "--factory", "example-short"], r)).exitCode).toBe(0);
    expect(r.sent.at(-1)).toMatchObject({ method: "POST", path: "/v1/queues/default/push-csv" });
  });

  it("drains a worker, and lets it take runs again", async () => {
    const r = recorder();
    for (const verb of ["drain", "resume"]) expect((await runFactorifyCli(["workers", verb, "w1"], r)).exitCode).toBe(0);
    expect(r.sent.map(({ method, path }) => `${method} ${path}`)).toEqual(["POST /v1/workers/w1/drain", "POST /v1/workers/w1/resume"]);
  });

  it("names every command for a person in its help, and each says more of itself", async () => {
    const { stdout } = await runFactorifyCli(["help"]);
    for (const name of ["status", "diagnose", "watch", "review", "approve", "reject", "send-back", "cancel", "install", "update", "uninstall", "verticals", "import"]) {
      expect(stdout).toContain(`\n  factorify ${name}`);
      expect((await runFactorifyCli([name, "--help"])).stdout).toMatch(new RegExp(`^Usage: factorify ${name}\\b`));
    }
  });

  it("exits 1 when the control plane refuses, and 2 for an unknown command", async () => {
    const r = recorder((path) => (path === "/v1/admin/backup-db" ? 409 : path === "/health" ? 500 : 200));
    expect((await runFactorifyCli(["backup-db"], r)).exitCode).toBe(1);
    expect((await runFactorifyCli(["status"], r)).exitCode).toBe(1);
    expect((await runFactorifyCli(["runs", "resum", "run_1"], r)).exitCode).toBe(2);
  });

  it("says where no control plane answers and what to do, whichever command is typed", async () => {
    const nothing = { baseUrl: "http://cp.local", fetchImpl: () => Promise.reject(new Error("fetch failed")) };
    const stderr = "No control plane answers at http://cp.local (fetch failed). Start it, or say where it is with FACTORIFY_URL.\n";
    for (const command of ["status", "runs list", "health", "cp queues.list"]) {
      expect(await runFactorifyCli(command.split(" "), nothing), command).toEqual({ exitCode: 1, stdout: "", stderr });
    }
  });

  it("reads FACTORIFY_CONTROL_PLANE_URL, as the older CLI and the worker do", async () => {
    vi.stubEnv("FACTORIFY_URL", "");
    vi.stubEnv("FACTORIFY_CONTROL_PLANE_URL", "http://hosting.example:4310/");
    const { sent, fetchImpl } = recorder();
    await runFactorifyCli(["health"], { fetchImpl });
    expect(sent.map(({ url }) => url)).toEqual(["http://hosting.example:4310/health"]);
  });

  // Without its factory it would decay the arms of every one.
  it("bandits decay sends --factory and refuses a factor it cannot use", async () => {
    const r = recorder();
    const ok = await runFactorifyCli(["bandits", "decay", "--factory", "example-short", "--factor", "0.9"], r);
    expect(ok.exitCode).toBe(0);
    expect(parseJson(r.sent[0]?.body ?? "")).toEqual({ factoryId: "example-short", decayFactor: 0.9 });

    for (const bad of ["0,9", "abc", "1.5", "0.2"]) {
      const res = await runFactorifyCli(["bandits", "decay", "--factor", bad], r);
      expect(res.exitCode).toBe(2);
    }
    expect(r.sent).toHaveLength(1);
    // How much is then up to the control plane.
    await runFactorifyCli(["bandits", "decay"], r);
    expect(parseJson(r.sent[1]?.body ?? "")).toEqual({});
  });

  it("queues push sends the --factory flag even when the JSON file names another factory", async () => {
    const dir = tempDir();
    const file = join(dir, "items.json");
    writeFileSync(file, JSON.stringify({ factoryId: "example-editorial", items: [{ title: "Rivers", payloadJson: "{}" }] }));
    const r = recorder();
    const res = await runFactorifyCli(["queues", "push", "--queue", "morning", "--factory", "example-short", "--file", file], r);
    expect(res.exitCode).toBe(0);
    expect(parseJson(r.sent[0]?.body ?? "")).toMatchObject({ factoryId: "example-short" });
  });

  it("runs resume carries on where the run failed, or goes back to the step --from names", async () => {
    const r = recorder();
    expect((await runFactorifyCli(["runs", "resume", "run_1"], r)).exitCode).toBe(0);
    expect((await runFactorifyCli(["runs", "resume", "run_1", "--from", "draft"], r)).exitCode).toBe(0);
    expect(r.sent.map(({ path, body }) => [path, parseJson(body)])).toEqual([
      ["/v1/runs/run_1/resume", { invalidateDownstream: true }],
      ["/v1/runs/run_1/resume", { fromStage: "draft", invalidateDownstream: true }],
    ]);

    expect((await runFactorifyCli(["runs", "resume", "run_1", "--from"], r)).exitCode).toBe(2);
    expect(r.sent).toHaveLength(2);
  });

  it("accepts --flag=value, and refuses a scoping flag with no value", async () => {
    const r = recorder();
    const ok = await runFactorifyCli(["bandits", "decay", "--factory=example-short", "--factor=0.9"], r);
    expect(ok.exitCode).toBe(0);
    expect(parseJson(r.sent[0]?.body ?? "")).toEqual({ factoryId: "example-short", decayFactor: 0.9 });

    const bare = await runFactorifyCli(["bandits", "decay", "--factory"], r);
    expect(bare.exitCode).toBe(2);
    expect(r.sent).toHaveLength(1);
  });
});

describe("queues push-csv arguments", () => {
  const run = async (args: ReadonlyArray<string>) => {
    const dir = tempDir();
    writeFileSync(join(dir, "b.csv"), "title\nHello\n");
    writeFileSync(join(dir, "b.txt"), "title\nHello\n");
    const r = recorder();
    const res = await runFactorifyCli(args.map((a) => a.replace("{dir}", dir)), r);
    return { res, urls: r.sent.map(({ url }) => url) };
  };

  it("fills the slots no flag covered, in order", async () => {
    const a = await run(["queues", "push-csv", "{dir}/b.csv", "--queue", "morning", "example-short"]);
    expect(a.urls).toEqual(["http://cp.local/v1/queues/morning/push-csv?factoryId=example-short"]);
    const b = await run(["queues", "push-csv", "--file", "{dir}/b.csv", "morning", "example-short"]);
    expect(b.urls).toEqual(["http://cp.local/v1/queues/morning/push-csv?factoryId=example-short"]);
    const c = await run(["queues", "push-csv", "{dir}/b.csv", "morning", "example-short"]);
    expect(c.urls).toEqual(["http://cp.local/v1/queues/morning/push-csv?factoryId=example-short"]);
  });

  // They once became runs of the example factory.
  it("asks for the factory when none is named", async () => {
    const r = await run(["queues", "push-csv", "--file", "{dir}/b.csv", "morning"]);
    expect(r.res.exitCode).toBe(2);
    expect(r.res.stderr).toContain("push-csv <file.csv> <queueId> <factoryId>");
    expect(r.urls).toEqual([]);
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

// What is misspelled or left out decides what a command does it to: one factory or all of them, this queue or another.
describe("a command line that is wrong", () => {
  it.each([
    ["queues push --queu morning --factory f --file items.json", "Unknown option: --queu"],
    ["queues push --factory f --file items.json --queue", "--queue needs a value"],
    ["queues push --queue morning --factory f", "Something is missing"],
    ["queues list --json", "Unknown option: --json"],
    ["queues drain -all", "Unknown option: -all"],
    ["runs list --factoryId films", "Unknown option: --factoryId"],
    ["runs list --status", "--status needs a value"],
    ["runs show", "Something is missing"],
    ["bandits decay --factoryId films", "Unknown option: --factoryId"],
    ["bandits select", "Something is missing"],
    ["workers drain w1 w2", "Unexpected argument: w2"],
    ["events list --typ run.failed", "Unknown option: --typ"],
    ["backup-db now", "Unexpected argument: now"],
    // Without a word, the control plane would answer with 50, or with 200.
    ["runs list --limit x", '--limit cannot be "x". It takes a number: How many, up to 200. By default 50.'],
    ["runs list --limit 500", '--limit cannot be "500". It takes a number: How many, up to 200. By default 50.'],
    ["events list --limit 0", '--limit cannot be "0". It takes a number: How many, up to 200. By default 50.'],
    ["cp runs.list --limit 2.5", '--limit cannot be "2.5". It takes a number: How many, up to 200. By default 50.'],
    ["cp runs.list --rootsOnly yes", '--rootsOnly cannot be "yes". It takes true or false: true for only runs that no other run started.'],
    ["bandits decay --factory films --factory news", "--factory is there twice"],
    // An empty variable of a shell, as in "$FACTORY".
    ["queues push-csv items.csv morning ", "An argument is empty"],
    ["workers drain ", "An argument is empty"],
  ])("%s sends nothing and says why", async (line, why) => {
    const r = recorder();
    const { exitCode, stderr } = await runFactorifyCli(line.split(" "), r);
    expect([exitCode, stderr.split("\n")[0], r.sent]).toEqual([2, why, []]);
    expect(stderr).toContain("\nUsage: factorify ");
  });

  it("names the event types when one of those that were typed is none", async () => {
    const r = recorder();
    const { exitCode, stderr } = await runFactorifyCli(["events", "list", "--type", "run_passed,run.failed"], r);
    expect([exitCode, r.sent]).toEqual([2, []]);
    expect(stderr).toMatch(/^There is no event type "run\.failed"\. There are: run_created, .*\brun_failed\b/);
    expect((await runFactorifyCli(["events", "list", "--type", "run_passed, run_failed"], r)).exitCode).toBe(0);
  });

  it("asks for help without doing it", async () => {
    const r = recorder();
    expect(await runFactorifyCli(["bandits", "decay", "--help"], r)).toEqual({ exitCode: 0, stdout: "Usage: factorify bandits decay [--factory <id>] [--factor 0.95]\n", stderr: "" });
    expect(r.sent).toEqual([]);
  });

  it("lists the commands that begin with a word, when asked for help on it or when the next word is none of them", async () => {
    const commands = [
      "Usage: factorify workers list",
      "Usage: factorify workers drain <workerId>",
      "Usage: factorify workers resume <workerId>",
      "",
    ].join("\n");
    const r = recorder();
    expect(await runFactorifyCli(["workers", "--help"], r)).toEqual({ exitCode: 0, stdout: commands, stderr: "" });
    expect(await runFactorifyCli(["workers", "stop", "w1"], r)).toEqual({ exitCode: 2, stdout: "", stderr: `Unknown factorify command: workers stop w1\n${commands}` });
    expect(r.sent).toEqual([]);
  });
});

describe("list paging flags", () => {
  const call = async (args: ReadonlyArray<string>) => {
    const r = recorder();
    await runFactorifyCli(args, r);
    return r.sent[0]?.url;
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

// The backup, its check and its upload run inside the request.
describe("backup-db timeout", () => {
  it.each([[["backup-db"]], [["cp", "admin.backupDb"]]])("%j waits longer than the 30 s used for ordinary calls", async (argv) => {
    let timeoutMs = 0;
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      timeoutMs = ms;
      return realTimeout(ms);
    });
    try {
      await runFactorifyCli(argv, recorder());
      expect(timeoutMs).toBeGreaterThanOrEqual(10 * 60_000);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("factorify cp", () => {
  it("lists every use case in the catalog", async () => {
    const res = await runFactorifyCli(["cp", "list"]);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toMatch(/^schedules\.list +GET \/v1\/schedules +/m);
    expect(res.stdout).toMatch(/^queues\.push +.* Can start work that costs money\.$/m);
    expect(res.stdout).toMatch(/^webhooks\.ingest +POST \/v1\/webhooks\/:triggerId\/ingest +/m);
    const json = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.Struct({ id: Schema.String }))))(
      (await runFactorifyCli(["cp", "list", "--json"])).stdout,
    );
    expect(json.map((entry) => entry.id)).toContain("bandits.decay");
  });

  it("calls any use case from flags and --json, with the worker token", async () => {
    const r = { ...recorder(), env: { FACTORIFY_WORKER_TOKEN: "tok" } };
    expect((await runFactorifyCli(["cp", "schedules.get", "--scheduleId", "sch 1"], r)).exitCode).toBe(0);
    expect(r.sent[0]).toMatchObject({ method: "GET", url: "http://cp.local/v1/schedules/sch%201", body: "" });
    expect(r.sent[0]?.headers.get("authorization")).toBe("Bearer tok");

    expect((await runFactorifyCli(["cp", "runs.list", "--factoryId=f1", "--limit", "5"], r)).exitCode).toBe(0);
    expect(r.sent[1]?.url).toBe("http://cp.local/v1/runs?factoryId=f1&limit=5");

    const decay = await runFactorifyCli(["cp", "bandits.decay", "--json", '{"decayFactor":0.9}', "--factoryId", "f1"], r);
    expect(decay.exitCode).toBe(0);
    expect(decay.stdout).toBe('{"ok":true}\n');
    expect(r.sent[2]).toMatchObject({ method: "POST", url: "http://cp.local/v1/bandits/decay" });
    expect(parseJson(r.sent[2]?.body ?? "")).toEqual({ decayFactor: 0.9, factoryId: "f1" });
  });

  it("reads a flag as the use case takes it: as text, or as a number, a flag or a list", async () => {
    const r = recorder();
    expect((await runFactorifyCli(["cp", "queues.create", "--id", "7", "--maxConcurrency", "4"], r)).exitCode).toBe(0);
    expect(parseJson(r.sent[0]?.body ?? "")).toEqual({ id: "7", maxConcurrency: 4 });
    expect((await runFactorifyCli(["cp", "queues.push", "--queueId", "q", "--factoryId", "f", "--items", '[{"title":"One","payloadJson":"{}"}]'], r)).exitCode).toBe(0);
    expect(parseJson(r.sent[1]?.body ?? "")).toEqual({ factoryId: "f", items: [{ title: "One", payloadJson: "{}" }] });
  });

  it("answers input the control plane would refuse as it would, without sending it", async () => {
    const r = recorder();
    const res = await runFactorifyCli(["cp", "bandits.decay", "--decayFactor", "much"], r);
    expect(res.exitCode).toBe(1);
    expect(Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ error: Schema.String, code: Schema.String })))(res.stdout))
      .toMatchObject({ code: "bad_request" });
    expect(res.stdout).toContain("bandits.decay: ");
    expect(r.sent).toEqual([]);
  });

  it("refuses a field that the use case does not have, and names those that it has", async () => {
    const r = recorder();
    const { exitCode, stderr } = await runFactorifyCli(["cp", "bandits.decay", "--factory", "films", "--decayFactor", "0.9"], r);
    expect([exitCode, stderr.split("\n")[0]]).toEqual([2, 'bandits.decay has no field "factory". It takes: factoryId and decayFactor']);
    for (const { id } of controlPlaneCatalog) {
      const refused = await runFactorifyCli(["cp", id, "--json", '{"nothing":1}'], r);
      expect([refused.exitCode, refused.stderr.split(".").slice(0, 2).join(".")]).toEqual([2, `${id} has no field "nothing"`]);
    }
    expect(r.sent).toEqual([]);
  });

  it("lists the fields that a use case takes, with what each is and whether it is needed", async () => {
    const help = async (id: string) => (await runFactorifyCli(["cp", id, "--help"], recorder())).stdout.split("\n");
    expect(await help("proposals.decide")).toEqual([
      "Usage: factorify cp proposals.decide [--<field> <value> ...] [--json '{...}']",
      "",
      expect.stringMatching(/^Activate or retire the candidate arm of a proposal\b.* needs the operator token\b/),
      "",
      "  --decision    needed  one of activate, retire",
      "  --proposalId  needed  text",
      "",
    ]);
    expect(await help("queues.create")).toContainEqual(expect.stringMatching(/^ {2}--maxConcurrency {2,}a number$/));
    expect(await help("queues.push")).toContainEqual(expect.stringMatching(/^ {2}--items +needed {2}a list in JSON$/));
    expect(await help("runs.list")).toContainEqual(expect.stringMatching(/^ {2}--limit +a number\. How many, up to 200\. By default 50\.$/));
    expect(await help("queues.list")).toContain("It takes no fields.");
    for (const { id } of controlPlaneCatalog) {
      for (const line of (await help(id)).slice(4, -1)) expect(line, id).toMatch(/^It takes no fields\.$|^ {2}--\w+ +(needed +)?(text|an? .*number|true or false|an? .+ in JSON|one of \w)/);
    }
  });

  it("exits 2 for an unknown use case or a flag without a value", async () => {
    const r = recorder();
    for (const args of [["cp"], ["cp", "schedules.nope"], ["cp", "schedules.get", "--scheduleId"], ["cp", "runs.list", "--json", "[1]"]]) {
      expect((await runFactorifyCli(args, r)).exitCode, args.join(" ")).toBe(2);
    }
    expect(r.sent).toEqual([]);
  });
});
