/** `factorify worker start` against a control plane that only answers as each test says. */
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { e2e, WORKER_TOKEN } from "@factorify/worker/testing";
import { fakeR2Config, openFakeR2, tempDir } from "@factorify/testing/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runFactorifyCli } from "./factorify-cli";

const { openLab } = e2e();
/** A vertical whose one workflow makes a page. */
const PAGES = fileURLToPath(new URL("./test-verticals", import.meta.url));
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** A project folder with one workflow, an agent program on its PATH, and settings of its own. */
const project = () => {
  const dir = tempDir();
  const plugin = (name: string, code: string) => {
    mkdirSync(join(dir, "verticals", name), { recursive: true });
    writeFileSync(join(dir, "verticals", name, "index.mjs"), code);
  };
  // The key is how @factorify/sdk marks a workflow; a plugin outside the repository cannot import it here.
  plugin("news", `export const plugin = { factories: [{ workflow: { name: "article", version: 2, "~@factorify/sdk/Workflow": () => undefined }, previousWorkflows: [{ name: "article", version: 1, "~@factorify/sdk/Workflow": () => undefined }, "not one"] }] };`);
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "claude"), "#!/bin/sh\n");
  chmodSync(join(dir, "bin", "claude"), 0o755);
  const configPath = join(dir, "config.toml");
  writeFileSync(configPath, `[control_plane]\nsecrets_env_path = "${join(dir, "runtime.env")}"\n`);
  const env = { PATH: join(dir, "bin"), FACTORIFY_CONFIG_PATH: configPath, FACTORIFY_VERTICALS_DIR: join(dir, "verticals") };
  return { dir, plugin, env };
};

/** Answers every call, except that a set token is asked for when a worker registers. `job` is what a claim gives. */
const controlPlane = async (token?: string, job: object | null = null) => {
  const registered: Array<{ readonly auth: string | undefined; readonly body: string }> = [];
  const paths: Array<string> = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => {
      paths.push(req.url ?? "");
      const registering = req.url?.endsWith("/register") === true;
      if (registering) registered.push({ auth: req.headers.authorization, body });
      const refused = registering && token !== undefined && req.headers.authorization !== `Bearer ${token}`;
      res.writeHead(refused ? 401 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify(refused ? { error: "Unauthorized", code: "unauthorized" } : { ok: true, job }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  const address = server.address();
  return { url: `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`, registered, paths };
};

/** Run the command; one that starts a worker is stopped as soon as the worker says it takes work. */
const run = async (args: ReadonlyArray<string>, env: Readonly<Record<string, string>>, baseUrl = "http://127.0.0.1:1") => {
  const stopping = new AbortController();
  const lines: Array<string> = [];
  const print = (line: string) => {
    lines.push(line);
    if (line.startsWith("Worker ")) stopping.abort();
  };
  const result = await runFactorifyCli(["worker", "start", ...args], { env, baseUrl, print, stop: stopping.signal });
  return { ...result, lines };
};

describe("factorify worker start", () => {
  it("registers the workflows it found, says so in one line, and ends well when stopped", async () => {
    const { env } = project();
    const cp = await controlPlane("from-env");
    const result = await run(["--queues", "agent=2", "--name", "Kitchen"], { ...env, FACTORIFY_WORKER_TOKEN: "from-env" }, cp.url);
    expect(result).toMatchObject({ exitCode: 0, stderr: "", stdout: "Worker stopped\n" });
    expect(result.lines.filter((line) => line.startsWith("Worker "))).toEqual([
      expect.stringMatching(new RegExp(`^Worker worker-.*kitchen takes article@2, article@1 from ${cp.url} \\(queues: agent=2@provider; agents: claude\\)`)),
    ]);
    // It answers only once the control plane knows the worker is gone.
    expect(cp.paths.filter((path) => path.endsWith("/deregister"))).toHaveLength(1);
    expect(cp.registered.map(({ auth }) => auth)).toEqual(["Bearer from-env"]);
    expect(cp.registered[0]?.body).toContain("article");
  });

  // @spec INV-DISPATCH-075
  it("says why it stopped when its control plane is newer than it can read", async () => {
    const { env } = project();
    const cp = await controlPlane(undefined, { id: "run_a" });
    const { exitCode, stdout, stderr } = await runFactorifyCli(["worker", "start"], { env: { ...env, FACTORIFY_HEARTBEAT_MS: "1000" }, baseUrl: cp.url, print: () => undefined });
    expect({ exitCode, stdout, stderr }).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: `Worker stopped: The control plane at ${cp.url} is newer than this worker, which cannot read its answers. Update this worker\n`,
    });
    expect(cp.paths.at(-1)).toMatch(/\/deregister$/);
  });

  it("reads who it is and how often it asks from the environment, for a machine that is set up once", async () => {
    const { env } = project();
    const cp = await controlPlane();
    const { lines } = await run([], { ...env, FACTORIFY_WORKER_ID: "studio-one", FACTORIFY_WORKER_NAME: "Render box", FACTORIFY_HOST_SLUG: "studio", FACTORIFY_POLL_MS: "250", FACTORIFY_HEARTBEAT_MS: " " }, cp.url);
    expect(lines.at(-1)).toMatch(/^Worker studio-one takes /);
    expect(cp.registered[0]?.body).toContain('"hostSlug":"studio"');
    expect(cp.registered[0]?.body).toContain('"name":"Render box"');
    await run(["--name", "Kitchen"], { ...env, FACTORIFY_WORKER_NAME: "Render box" }, cp.url);
    expect(cp.registered[1]?.body).toContain('"name":"Kitchen"');
  });

  it("refuses an interval that would make it ask without a pause, or never", async () => {
    const { env } = project();
    const cp = await controlPlane();
    for (const [name, value] of [
      ["FACTORIFY_POLL_MS", "3s"],
      ["FACTORIFY_POLL_MS", "0"],
      ["FACTORIFY_HEARTBEAT_MS", "-5"],
      ["FACTORIFY_HEARTBEAT_MS", "999"],
    ] as const) {
      const { exitCode, stderr } = await run([], { ...env, [name]: value }, cp.url);
      expect(exitCode).toBe(1);
      expect(stderr).toContain(`${name} must be a whole number of milliseconds`);
    }
  });

  it("takes the token from the flag, then the environment, then the file the settings name", async () => {
    const { dir, env } = project();
    const cp = await controlPlane();
    writeFileSync(join(dir, "runtime.env"), 'OTHER=1\nFACTORIFY_WORKER_TOKEN="from-file"\n');
    await run([], env, cp.url);
    await run([], { ...env, FACTORIFY_WORKER_TOKEN: "from-env" }, cp.url);
    await run(["--token=from-flag"], { ...env, FACTORIFY_WORKER_TOKEN: "from-env" }, cp.url);
    expect(cp.registered.map(({ auth }) => auth)).toEqual(["Bearer from-file", "Bearer from-env", "Bearer from-flag"]);
  });

  it("offers the media providers whose key is set, without saying the key", async () => {
    const { env } = project();
    const cp = await controlPlane();
    await run([], env, cp.url);
    const { lines } = await run([], { ...env, ELEVENLABS_API_KEY: "sk-secret" }, cp.url);
    const [without, withKey] = cp.registered.map(({ body }) => body);
    expect(without).not.toContain("media:");
    expect(withKey).toContain('"media:elevenlabs"');
    expect(`${withKey}${lines.join()}`).not.toContain("sk-secret");
  });

  /** Where the file is that a worker with these settings makes, in a run of its own. */
  const carryPage = async (lab: Awaited<ReturnType<typeof openLab>>, settings: Readonly<Record<string, string>>) => {
    await lab.push("pages", "run_page");
    const stopping = new AbortController();
    const worker = runFactorifyCli(["worker", "start", "--verticals", PAGES], {
      env: { ...project().env, ...settings, PATH: process.env["PATH"], FACTORIFY_WORKER_TOKEN: WORKER_TOKEN },
      baseUrl: lab.base,
      print: () => undefined,
      stop: stopping.signal,
    });
    await lab.until("run_page", "passed");
    stopping.abort();
    await worker;
    return (await lab.entry("run_page", "page")).artifact?.uri;
  };

  it("sends finished files to its own R2, past the control plane", async () => {
    const r2 = await openFakeR2();
    vi.stubGlobal("fetch", r2.fetch);
    cleanups.push(() => void vi.unstubAllGlobals());
    const { accountId, bucket, accessKeyId, secretAccessKey } = fakeR2Config;
    const uri = await carryPage(await openLab(PAGES), { R2_ACCOUNT_ID: accountId, R2_BUCKET: bucket, R2_ACCESS_KEY_ID: accessKeyId, R2_SECRET_ACCESS_KEY: secretAccessKey });
    expect(uri).toMatch(/^r2:\/\/media\/runs\/run_page\/attempt-1\//);
    expect(r2.uploads()).toEqual([uri?.replace("r2://media/", "")]);
  }, 30_000);

  it("shares the control plane's folder in the home folder, as the control plane reads the same setting", async () => {
    const lab = await openLab(PAGES);
    vi.stubEnv("HOME", lab.dir);
    cleanups.push(() => void vi.unstubAllEnvs());
    expect(await carryPage(lab, { FACTORIFY_ARTIFACTS_ROOT: "~/artifacts" })).toContain(join(lab.dir, "artifacts/run_page/attempt-1/"));
  }, 30_000);

  it("starts without a token when the settings cannot be read, and says so", async () => {
    const { dir, env } = project();
    const cp = await controlPlane();
    writeFileSync(join(dir, "config.toml"), "[broken\n");
    const { exitCode, lines } = await run([], env, cp.url);
    expect(exitCode).toBe(0);
    expect(lines[0]).toContain("Not on PATH");
    expect(lines[1]).toContain("no worker token from the settings");
  });

  it("says where a refused token came from, and never prints it", async () => {
    const { env } = project();
    const cp = await controlPlane("right");
    const wrong = await run([], { ...env, FACTORIFY_WORKER_TOKEN: "wrong-secret" }, cp.url);
    expect(wrong).toMatchObject({ exitCode: 1, stdout: "" });
    expect(wrong.stderr).toContain(`${cp.url} refused the worker token from FACTORIFY_WORKER_TOKEN`);
    expect(wrong.stderr + wrong.lines.join()).not.toContain("wrong-secret");
    expect((await run([], env, cp.url)).stderr).toContain("asks for a worker token, and none is set");
  });

  it("says at once that no control plane answers", async () => {
    const { env } = project();
    const { exitCode, stderr } = await run(["--url", "http://127.0.0.1:1"], env);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("No control plane answers at http://127.0.0.1:1");
    expect((await run(["--url", "nonsense"], env)).stderr).toContain("Not a URL: nonsense");
  });

  it("says which folder has no workflows, and what kept a plugin from loading", async () => {
    const { dir, plugin, env } = project();
    expect((await run(["--verticals", join(dir, "nowhere")], env)).stderr).toContain(`No folder ${join(dir, "nowhere")}`);
    plugin("news", "export const plugin = { factories: [{ id: 'stages-only' }] };");
    plugin("half", "throw new Error('lost my notes');");
    const { exitCode, stderr } = await run([], env);
    expect(exitCode).toBe(1);
    expect(stderr).toContain(`No workflows found in ${join(dir, "verticals")}`);
    expect(stderr).toContain("lost my notes");
  });

  it("warns when a plugin did not load or no agent program is there, and starts with the rest", async () => {
    const { plugin, env } = project();
    const cp = await controlPlane();
    plugin("half", "throw new Error('lost my notes');");
    const { exitCode, lines } = await run([], { ...env, PATH: "" }, cp.url);
    expect(exitCode).toBe(0);
    expect(lines[0]).toContain("lost my notes");
    expect(lines[1]).toMatch(/no agent program found on PATH \(claude, /);
    expect(lines[2]).toContain("agents: none");
  });

  it("refuses the old name of its queues, which would leave it with the default ones", async () => {
    const { env } = project();
    const { exitCode, stderr } = await run([], { ...env, FACTORIFY_LANES: "gpu=1" });
    expect(exitCode).toBe(1);
    expect(stderr).toContain("FACTORIFY_LANES is now FACTORIFY_QUEUES");
  });

  it("refuses queues and options it cannot read", async () => {
    const { env } = project();
    const cp = await controlPlane();
    expect((await run(["--queues", "gpu"], env, cp.url)).stderr).toContain("Worker queues:");
    expect((await run([], { ...env, FACTORIFY_QUEUES: "gpu=0" }, cp.url)).stderr).toContain("Worker queues:");
    for (const [args, problem] of [
      [["--tokn", "x"], "Unknown option: --tokn"],
      [["--name"], "--name needs a value"],
    ] as const) {
      const { exitCode, stderr } = await run(args, env);
      expect(exitCode).toBe(2);
      expect(stderr).toContain(problem);
    }
  });

  it("is part of the CLI, whose help prefers the token from the environment", async () => {
    expect((await runFactorifyCli(["help"])).stdout).toContain("factorify worker start");
    const help = await runFactorifyCli(["worker", "start", "--help"]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("Set the worker token as FACTORIFY_WORKER_TOKEN");
    expect((await runFactorifyCli(["worker", "begin"])).stderr).toContain("Unknown worker command: begin");
    // A service that starts it so would otherwise end well, and carry nothing.
    expect(await runFactorifyCli(["worker", "--name", "films"])).toMatchObject({ exitCode: 2, stdout: "" });
    const { env } = project();
    vi.stubEnv("FACTORIFY_CONFIG_PATH", env.FACTORIFY_CONFIG_PATH);
    vi.stubEnv("FACTORIFY_VERTICALS_DIR", env.FACTORIFY_VERTICALS_DIR);
    cleanups.push(() => void vi.unstubAllEnvs());
    expect((await runFactorifyCli(["worker", "start"], { baseUrl: "http://127.0.0.1:1" })).stderr).toContain("No control plane answers");
  });
});
