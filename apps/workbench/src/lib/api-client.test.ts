import { describe, expect, it, onTestFinished, vi } from "@effect/vitest";
import { controlPlaneContracts } from "@factorify/application/control-plane/catalog";
import { RunEntrySchema } from "@factorify/sdk/protocol";
import { Effect, Schema } from "effect";
import { HtmlLocator } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { inWorkbench } from "../testing";
import { answered, asked as question, ran } from "../testing/conversation";
import { article, factoryRow, olderRunData, paused, runRow, waitingRun, workflowRunData } from "../testing/fixtures";
import { ask, getConversation, getLatestWorkflowRun, getWorkflowHierarchy, listFactories, readText } from "./api-client";
import type { WorkbenchApiError } from "./errors";
import type { WorkflowHierarchyData } from "./types";

const { attr, text } = Locator;

describe("the control plane client", () => {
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

  it.effect("reads a run's entries with the run, and what keeps it from starting while it is queued", () => Effect.gen(function* () {
    const asked = serve(waitingRun);
    const data = yield* getWorkflowHierarchy({ runId: "run_1" });
    expect(data.workflowRun).toEqual(waitingRun.workflowRun);
    expect([...asked].sort()).toEqual(["/v1/runs/run_1/entries", "/v1/runs/run_1/hierarchy"]);
    const { latest } = yield* getLatestWorkflowRun("articles");
    expect(latest?.entries).toEqual(article);

    const queued = workflowRunData([], { run: { status: "queued" }, findings: [paused] });
    serve(queued);
    expect((yield* getWorkflowHierarchy({ runId: "run_1" })).workflowRun).toEqual(queued.workflowRun);
  }));

  it.effect("reads a run without what its agents said, which is read for each conversation by itself", () => Effect.gen(function* () {
    serve(olderRunData());
    const others = fetch;
    const searched: Array<string> = [];
    vi.stubGlobal("fetch", (url: string) => {
      searched.push(new URL(url, "http://workbench").search);
      return others(url);
    });
    yield* getWorkflowHierarchy({ runId: "run_1" });
    expect(searched).toEqual(["?withoutTranscript=true"]);
  }));

  it.effect("reads the answers of a control plane that still sends stages and of one that no longer does", () => Effect.gen(function* () {
    const run = { ...olderRunData(), stagesJson: '[{"id":"write"}]' };
    const factory = factoryRow("clips");
    for (const [hierarchy, row] of [[run, { ...factory, stages_json: "[]" }], [olderRunData(), factory]] as const) {
      vi.stubGlobal("fetch", (url: string) => Promise.resolve(Response.json(url.includes("/factories") ? { factories: [row], rubrics: [] } : hierarchy)));
      expect(yield* getWorkflowHierarchy({ runId: "run_1" })).toEqual(olderRunData());
      expect(yield* listFactories()).toEqual([factory]);
    }
  }));

  // A form that is being sent stays open until there is an answer, so there has to be one.
  it.effect("stops waiting for an answer that does not come, and says what that means", () => Effect.gen(function* () {
    const clock = vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
    onTestFinished(() => clock.mockRestore());
    vi.stubGlobal("fetch", (_url: string, { signal }: RequestInit) => (signal?.aborted ? Promise.reject(new DOMException("signal timed out", "TimeoutError")) : Promise.resolve(Response.json({ factories: [], rubrics: [] }))));
    const asked = <A>(call: Effect.Effect<A, WorkbenchApiError>) => Effect.map(Effect.flip(call), ({ message, status }) => ({ message, status }));
    expect(yield* asked(listFactories())).toEqual({ status: 0, message: "The control plane did not answer within a minute" });
    // Whether it was done is not known.
    const sent = ask(controlPlaneContracts.factories.setApproval, { factoryId: "articles", mode: "auto_approve" });
    expect(yield* asked(sent)).toEqual({ status: 0, message: "The control plane did not answer within a minute. It may have done it all the same, so look before you try again." });
  }));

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

  it.effect("reads a file of a run as text, by the address it is served at, and says why when it can't", () => Effect.gen(function* () {
    const files = new Map([["/v1/artifacts/run_1/board.html", new Response("<h1>Hi</h1>", { headers: { "Content-Disposition": "attachment" } })], ["/v1/artifacts/run_1/huge.html", new Response("x".repeat(4 * 1024 * 1024 + 1))]]);
    vi.stubGlobal("fetch", (url: string) => Promise.resolve(files.get(url) ?? Response.json({ error: "The file has been pruned" }, { status: 404 })));
    expect(yield* readText("/v1/artifacts/run_1/board.html")).toBe("<h1>Hi</h1>");
    expect(yield* Effect.flip(readText("/v1/artifacts/run_1/gone.html"))).toMatchObject({ status: 404, message: "The file has been pruned", path: "/v1/artifacts/run_1/gone.html" });
    // A page that large would be held twice by the browser, as text and as a document.
    expect(yield* Effect.flip(readText("/v1/artifacts/run_1/huge.html"))).toMatchObject({ status: 413, message: "The file takes 4194305 characters; the most is 4194304" });
    vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
    expect(yield* Effect.flip(readText("/v1/artifacts/run_1/board.html"))).toMatchObject({ status: 0, message: "Network error calling /v1/artifacts/run_1/board.html: Error: offline" });
  }));

  it.effect("asks for no entries of a run from before workflows were code", () => Effect.gen(function* () {
    const asked = serve(olderRunData());
    const data = yield* getWorkflowHierarchy({ runId: "run_1" });
    expect(data.workflowRun).toBeUndefined();
    expect(asked).toEqual(["/v1/runs/run_1/hierarchy"]);
    expect(yield* getLatestWorkflowRun("clips")).toEqual({ latest: null });
  }));

  describe("one conversation", () => {
    /** Answers with what is said and done of the whole run, or of the conversation or the step that is asked for. */
    const holds = (rows: Pick<WorkflowHierarchyData, "agentThread" | "streamItems">) =>
      vi.stubGlobal("fetch", (url: string) => {
        const { pathname, searchParams } = new URL(url, "http://workbench");
        const [session, step] = [searchParams.get("sessionId"), searchParams.get("stageId")];
        const ofWhole = (row: { readonly session_id: string; readonly stage_id: string }) => (step === null || row.stage_id === step) && (session === null || row.session_id === session);
        if (pathname.endsWith("/stream-events")) return Promise.resolve(Response.json({ runId: "run_1", items: rows.streamItems.filter(ofWhole) }));
        // The messages of a copy begin with those it was copied from.
        const messages = session === "copy" ? rows.agentThread.filter((row) => row.session_id === "copy" || row.turn_index <= 1) : rows.agentThread.filter(ofWhole);
        return Promise.resolve(Response.json({ runId: "run_1", messages }));
      });

    it.effect("has the work of the one it was copied from, up to where it was copied", () => Effect.gen(function* () {
      const agentThread = [
        question("Write", 0, { turn_index: 0 }), answered("Done", 9, { turn_index: 1 }), question("Shorter", 20, { turn_index: 2 }), answered("Done", 29, { turn_index: 3 }),
        question("Longer", 40, { turn_index: 2, session_id: "copy" }),
      ];
      const streamItems = [ran("ls", 1, 2), ran("pnpm test", 21, 22, "", { turn_index: 2 }), ran("wc notes.md", 41, null, "", { turn_index: 2, session_id: "copy" })];
      holds({ agentThread, streamItems });
      const { messages, items } = yield* getConversation({ runId: "run_1", sessionId: "copy" });
      expect(messages.map(({ content_text }) => content_text)).toEqual(["Write", "Done", "Longer"]);
      expect(items.map(({ title }) => title)).toEqual(["ls", "wc notes.md"]);
    }));

    it.effect("is all that a step said when its conversation is not known, and all of the run when the step said nothing", () => Effect.gen(function* () {
      holds({ agentThread: [question("Write", 0), question("Judge", 5, { session_id: "s2", stage_id: "judge" })], streamItems: [] });
      const said = (stageId: string) => Effect.map(getConversation({ runId: "run_1", stageId }), ({ messages }) => messages.map(({ content_text }) => content_text));
      expect(yield* said("judge")).toEqual(["Judge"]);
      expect(yield* said("render")).toEqual(["Write", "Judge"]);
      expect(yield* said("")).toEqual(["Write", "Judge"]);
    }));
  });
});
