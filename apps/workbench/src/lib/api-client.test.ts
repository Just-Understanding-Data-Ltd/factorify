import { RunEntrySchema } from "@factorify/sdk/protocol";
import { Effect, Schema } from "effect";
import { HtmlLocator } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { inWorkbench } from "../testing";
import { article, factoryRow, olderRunData, paused, runRow, waitingRun, workflowRunData } from "../testing/fixtures";
import { getLatestWorkflowRun, getWorkflowHierarchy, listFactories } from "./api-client";
import type { WorkflowHierarchyData } from "./types";

const { attr, text } = Locator;

describe("the control plane client", () => {
  afterEach(() => vi.unstubAllGlobals());

  /** Answers each route as the control plane would, and keeps the routes asked for. */
  const serve = ({ workflowRun, ...hierarchy }: WorkflowHierarchyData) => {
    const asked: Array<string> = [];
    const entries = Schema.encodeSync(Schema.Array(RunEntrySchema))(workflowRun?.entries ?? []);
    const { id, title, factory_id: factoryId, queue_id: queueId, status, attempts } = hierarchy.run;
    const diagnosed = { id, title, factoryId, queueId, status, step: "", workflow: "article@1", attempts };
    const answers = new Map<string, object>([
      ["/v1/runs/run_1/hierarchy", hierarchy],
      ["/v1/runs/run_1/entries", { entries }],
      ["/v1/runs/run_1/diagnosis", { run: diagnosed, findings: workflowRun?.findings ?? [] }],
      ["/v1/runs", { runs: [runRow(hierarchy.run)], nextCursor: null, hasMore: false, totalCount: 1 }],
    ]);
    vi.stubGlobal("fetch", (url: string) => {
      const [path = ""] = url.split("?");
      asked.push(path);
      const answer = answers.get(path);
      return Promise.resolve(answer ? Response.json(answer) : Response.json({ error: "Not found" }, { status: 404 }));
    });
    return asked;
  };

  it("reads a run's entries with the run, and what keeps it from starting while it is queued", async () => {
    const asked = serve(waitingRun);
    const data = await Effect.runPromise(getWorkflowHierarchy({ runId: "run_1" }));
    expect(data.workflowRun).toEqual(waitingRun.workflowRun);
    expect([...asked].sort()).toEqual(["/v1/runs/run_1/entries", "/v1/runs/run_1/hierarchy"]);
    const { latest } = await Effect.runPromise(getLatestWorkflowRun("articles"));
    expect(latest?.entries).toEqual(article);

    const queued = workflowRunData([], { run: { status: "queued" }, findings: [paused] });
    serve(queued);
    expect((await Effect.runPromise(getWorkflowHierarchy({ runId: "run_1" }))).workflowRun).toEqual(queued.workflowRun);
  });

  it("reads the answers of a control plane that still sends stages and of one that no longer does", async () => {
    const run = { ...olderRunData(), stagesJson: '[{"id":"write"}]' };
    const factory = factoryRow("clips");
    for (const [hierarchy, row] of [[run, { ...factory, stages_json: "[]" }], [olderRunData(), factory]] as const) {
      vi.stubGlobal("fetch", (url: string) => Promise.resolve(Response.json(url.includes("/factories") ? { factories: [row], rubrics: [] } : hierarchy)));
      expect(await Effect.runPromise(getWorkflowHierarchy({ runId: "run_1" }))).toEqual(olderRunData());
      expect(await Effect.runPromise(listFactories())).toEqual([factory]);
    }
  });

  // A header takes only Latin-1, so a file with another name could not be uploaded.
  it("uploads files one after the other, whatever their names are, and stops at the first that is refused", () => {
    serve(waitingRun);
    const others = fetch;
    const uploaded: Array<string> = [];
    vi.stubGlobal("fetch", (url: string) => {
      const { pathname, searchParams } = new URL(url, "http://workbench");
      if (pathname !== "/v1/runs/run_1/attachments") return others(url);
      const filename = searchParams.get("filename") ?? "";
      uploaded.push(filename);
      const attachment = { artifactId: `a${uploaded.length}`, mimeType: "image/png", filename, mediaUrl: "/f.png", bytes: 1, sha256: "ab" };
      return Promise.resolve(filename === "bad.png" ? Response.json({ error: "Too large" }, { status: 413 }) : Response.json({ attachment }));
    });
    const pick = (...names: ReadonlyArray<string>) => ({ files: names.map((name) => new File(["x"], name, { type: "image/png" })) });
    const attached = (nth: number) => Locator.make(`attachment ${nth}`, (root) => Locator.all(root, HtmlLocator.role("button", { name: /^Remove / })).slice(nth - 1, nth));
    return inWorkbench("/workflows/run_1?stage=draft-1&session=none", (play) =>
      Effect.gen(function* () {
        yield* play.change(attr("type", "file"), pick("\u622a\u56fe.png", "b.png"));
        yield* play.expect(attached(1)).toHaveAttribute("aria-label", "Remove \u622a\u56fe.png");
        yield* play.expect(attached(2)).toHaveAttribute("aria-label", "Remove b.png");
        yield* play.change(attr("type", "file"), pick("bad.png", "c.png"));
        yield* play.expect(text("Too large")).toExist();
        expect(uploaded).toEqual(["\u622a\u56fe.png", "b.png", "bad.png"]);
      }),
    );
  });

  it("asks for no entries of a run from before workflows were code", async () => {
    const asked = serve(olderRunData());
    const data = await Effect.runPromise(getWorkflowHierarchy({ runId: "run_1" }));
    expect(data.workflowRun).toBeUndefined();
    expect(asked).toEqual(["/v1/runs/run_1/hierarchy"]);
    expect(await Effect.runPromise(getLatestWorkflowRun("clips"))).toEqual({ latest: null });
  });
});
