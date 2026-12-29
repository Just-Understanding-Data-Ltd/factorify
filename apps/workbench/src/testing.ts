/** What the scene tests look for and compare with, and the whole workbench without a browser. Their data is in testing/fixtures.ts. */
import { type ComparedRun, DEFAULT_REVIEW_SETTINGS, type Preference, PreferenceSchema } from "@factorify/sdk/protocol";
import { compareProps, reviewProps, type TestReview } from "@factorify/sdk/testing";
import { type Duration, Effect, Layer, Schema } from "effect";
import { Command, Router, UiSchema } from "effect/ui";
import type { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay, TestHtmlHost } from "effect/ui/html/testing";
import { Dialog, DialogEvents } from "effect/ui/kit";
import { Locator, TestHost } from "effect/ui/testing";
import { vi } from "vitest";
import { App } from "./app/app";
import { WorkbenchServicesLayer } from "./app/services";
import { LeastTime } from "./lib/double-click";
import { WorkbenchRoute } from "./lib/routes";
import { entry, factoryRow, runRow, workflowRunData, workspaceRow } from "./testing/fixtures";

export const button = (name: string | RegExp) => HtmlLocator.role("button", { name });
export const link = (name: string | RegExp) => HtmlLocator.role("link", { name });

/** A row of a table, by words in it. */
export const row = (words: string) =>
  Locator.make(`the row of ${words}`, (root) => Locator.all(root, Locator.tag("tr")).filter((tr) => Locator.textOf(tr).includes(words)));

/** The first select that offers this choice. */
export const choice = (value: string) =>
  Locator.make(`the select that offers ${value}`, (root) =>
    Locator.all(root, Locator.tag("select")).filter((select) => Locator.all(select, Locator.attr("value", value)).length > 0).slice(0, 1),
  );

/** What the browser tells of a click with the main button, or of one with `other` changed. */
export const click = (other: Partial<Html.PointerPayload> = {}): Html.PointerPayload => ({
  button: 0, x: 0, y: 0, shift: false, ctrl: false, alt: false, meta: false, pointerId: 1, pointerType: "mouse", ...other,
});

/** What a dialog tells when somebody presses Escape. A scene does not press keys in one, so that is said for it: `.childEmit(...escaped)`. */
export const escaped = [Dialog, DialogEvents.RequestedClose({ reason: "escape-key" })] as const;

export const Answered = UiSchema.TaggedEnum({ Answered: {} });
const answered = () => Answered.Answered();
/** Makes a command one that a scene can look for: it compares only what was asked, not what the answer turns into. */
export const anyAnswer = Command.match({ onSuccess: answered, onFailure: answered });

type RunToReview = TestReview & { readonly run: { readonly id: string; readonly factoryId: string; readonly title: string; readonly workspaceId?: string } };

const comparedRun = ({ id }: RunToReview["run"]): ComparedRun => ({
  id, status: "waiting-human-review", ended: false, armId: `the settings of ${id}`, version: null, score: null, costMillicents: 0, createdAt: "2026-12-21T09:00:00.000Z", approvalId: `appr_${id}`, verdict: null, wentOn: false,
});
/** The entries of a run on its own page: a step for each that the review may send it back to, then the review. */
const entriesOf = ({ review, show }: RunToReview, waits: boolean) => {
  const steps = (review?.steps ?? []).map((name, index) => entry(name, index * 2 + 1, index * 2 + 2));
  const last = steps.length * 2 + 1;
  const asked = { kind: "review", status: waits ? "waiting" : "completed", ...(show === undefined ? {} : { show }) } as const;
  return [...steps, entry(review?.name ?? "review", last, waits ? null : last + 1, asked)];
};
const decodePreference = Schema.decodeSync(Schema.fromJsonString(Schema.Struct({ better: PreferenceSchema })));

/**
 * Has the workbench's requests answered as if these runs waited for a review. A run stops waiting once its review is
 * answered. The first two of one title can be compared, as A and B, under `comparisonId`. A list that asks for a
 * workspace has the runs of that one only. Gives what was sent, in order.
 */
export const stubControlPlane = (runs: ReadonlyArray<RunToReview>, comparisonId = "cmp_1") => {
  const sent: Array<{ readonly path: string; readonly body: string }> = [];
  const approvalOf = ({ review, run }: RunToReview) => review?.approvalId ?? `appr_${run.id}`;
  const waiting = new Map(runs.map((review) => [approvalOf(review), review]));
  const [a, b] = runs.filter(({ run }) => runs.some((other) => other.run.id !== run.id && other.run.title === run.title));
  let preferred: Preference | null = null;
  const answer = (path: string, { bucket, workspaceId }: { readonly bucket: string | null; readonly workspaceId: string | null }): object => {
    const [, opened, part] = /^\/v1\/runs\/([^/]+)\/(hierarchy|entries)$/.exec(path) ?? [];
    const onPage = runs.find(({ run }) => run.id === opened);
    if (onPage !== undefined) {
      const { id, title, factoryId } = onPage.run;
      const waits = waiting.has(approvalOf(onPage));
      const entries = entriesOf(onPage, waits);
      return part === "entries" ? { entries } : workflowRunData(entries, { run: { id, title, factory_id: factoryId, status: waits ? "waiting-human-review" : "passed" } });
    }
    const reviewed = /^\/v1\/runs\/(.+)\/review$/.exec(path)?.[1];
    if (reviewed !== undefined) {
      const review = runs.find(({ run }) => run.id === reviewed);
      const approvalId = review === undefined ? "" : approvalOf(review);
      const other = review === a ? b : review === b ? a : undefined;
      return reviewProps({ ...review, compareWith: preferred === null ? (other?.run.id ?? null) : null, review: waiting.has(approvalId) ? { ...review?.review, approvalId } : null });
    }
    if (path.startsWith(`/v1/comparisons/${comparisonId}`) && a && b) {
      const outcome = preferred && { better: preferred, reviewer: "operator", answeredAt: "2026-12-22T09:00:00.000Z", a: comparedRun(a.run), b: comparedRun(b.run), differences: [], toJudge: 0 };
      const comparison = { ...compareProps({ id: comparisonId, factoryId: a.run.factoryId, title: a.run.title, a: { show: a.show ?? null }, b: { show: b.show ?? null }, settings: a.settings ?? {} }), outcome };
      return path.endsWith("/answer") ? { ok: true, comparison } : comparison;
    }
    const decided = /^\/v1\/approvals\/(.+)\/resolve$/.exec(path)?.[1];
    if (decided !== undefined) return { ok: true, approvalId: decided, runId: waiting.get(decided)?.run.id ?? decided.replace("appr_", ""), nextStatus: "queued" };
    if (path.endsWith("/review-settings")) return { ok: true, factoryId: "example-editorial", settings: DEFAULT_REVIEW_SETTINGS };
    switch (path) {
      case "/v1/comparisons":
        return { ok: true, comparisonId, created: true, contests: [] };
      case "/v1/runs": {
        const asked = [...waiting.values()].filter(({ run }) => !workspaceId || run.workspaceId === workspaceId);
        const listed = bucket === null || bucket === "human-approval" ? asked.map(({ run }) => runRow({ id: run.id, title: run.title, factory_id: run.factoryId, workspace_id: run.workspaceId ?? null })) : [];
        return { runs: listed, totalCount: listed.length, hasMore: false, nextCursor: null };
      }
      case "/v1/factories":
        return { factories: [...new Set(runs.map(({ run }) => run.factoryId))].map((id) => factoryRow(id)), rubrics: [] };
      case "/v1/approvals":
        return { approvals: [] };
      case "/v1/workspaces": {
        const named = [...new Set(runs.flatMap(({ run }) => run.workspaceId ?? []))];
        return { workspaces: named.map((id) => workspaceRow(id)), totalCount: named.length, runsWithoutWorkspace: 0 };
      }
      default:
        return { ok: true };
    }
  };
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(url, "http://workbench");
    if (init?.method === "POST") {
      const body = String(init.body);
      sent.push({ path: pathname, body });
      if (pathname === `/v1/comparisons/${comparisonId}/answer`) preferred = decodePreference(body).better;
      waiting.delete(/^\/v1\/approvals\/(.+)\/resolve$/.exec(pathname)?.[1] ?? "");
    }
    return Promise.resolve(Response.json(answer(pathname, { bucket: searchParams.get("bucket"), workspaceId: searchParams.get("workspaceId") })));
  });
  return sent;
};

/** Has the requests to one address refused from now on. What they ask for is done all the same, as by somebody who was first. */
export const refuseAt = (path: string, error: string) => {
  const answer = fetch;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const answered = await answer(url, init);
    return new URL(url, "http://workbench").pathname === path ? Response.json({ error }, { status: 409 }) : answered;
  });
};

const mounted = HtmlPlay.make(App, Router.props(WorkbenchRoute));

/** Opens the workbench at an address, and does `use` with it. What has to outlast a double click takes `leastTime`, which is none unless it is given. */
export const inWorkbench = <A, E>(url: string, use: (play: Effect.Success<typeof mounted>) => Effect.Effect<A, E, Effect.Services<typeof mounted>>, leastTime: Duration.Input = 0) =>
  mounted.pipe(
    Effect.flatMap(use),
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(Router.memory({ routes: WorkbenchRoute, url }), WorkbenchServicesLayer, TestHtmlHost.layer()).pipe(
        Layer.provideMerge(TestHost.layer()),
        Layer.provideMerge(Layer.succeed(LeastTime, leastTime)),
      ),
    ),
    Effect.runPromise,
  );
