/** What the scene tests look for and compare with, and the whole workbench without a browser. Their data is in testing/fixtures.ts. */
import { reviewProps, type TestReview } from "@factorify/sdk/testing";
import { Effect, Layer } from "effect";
import { Command, Router, UiSchema } from "effect/ui";
import { HtmlLocator, HtmlPlay, TestHtmlHost } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { vi } from "vitest";
import { App } from "./app";
import { ControlPlaneClientLive } from "./lib/api-client";
import { WorkbenchServicesLayer } from "./queries";
import { WorkbenchRoute } from "./routes";
import { factoryRow, runRow } from "./testing/fixtures";

export const button = (name: string | RegExp) => HtmlLocator.role("button", { name });

/** The first select that offers this choice. */
export const choice = (value: string) =>
  Locator.make(`the select that offers ${value}`, (root) =>
    Locator.all(root, Locator.tag("select")).filter((select) => Locator.all(select, Locator.attr("value", value)).length > 0).slice(0, 1),
  );

export const Answered = UiSchema.TaggedEnum({ Answered: {} });
const answered = () => Answered.Answered();
/** Makes a command one that a scene can look for: it compares only what was asked, not what the answer turns into. */
export const anyAnswer = Command.match({ onSuccess: answered, onFailure: answered });

type RunToReview = TestReview & { readonly run: { readonly id: string; readonly factoryId: string; readonly title: string } };

/** Has the workbench's requests answered as if these runs waited for a review. A run stops waiting once its review is answered. Gives what was sent, in order. */
export const stubControlPlane = (runs: ReadonlyArray<RunToReview>) => {
  const sent: Array<{ readonly path: string; readonly body: string }> = [];
  const waiting = new Map(runs.map((review) => [`appr_${review.run.id}`, review]));
  const answer = (path: string, bucket: string | null): object => {
    const reviewed = /^\/v1\/runs\/(.+)\/review$/.exec(path)?.[1];
    if (reviewed !== undefined) {
      const review = runs.find(({ run }) => run.id === reviewed);
      const approvalId = `appr_${reviewed}`;
      return reviewProps({ ...review, review: waiting.has(approvalId) ? { ...review?.review, approvalId } : null });
    }
    switch (path) {
      case "/v1/runs": {
        const listed = bucket === "human-approval" ? [...waiting.values()].map(({ run }) => runRow({ id: run.id, title: run.title, factory_id: run.factoryId })) : [];
        return { runs: listed, totalCount: listed.length, hasMore: false, nextCursor: null };
      }
      case "/v1/factories":
        return { factories: [...new Set(runs.map(({ run }) => run.factoryId))].map((id) => factoryRow(id)) };
      case "/v1/approvals":
        return { approvals: [] };
      default:
        return { ok: true };
    }
  };
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(url, "http://workbench");
    if (init?.method === "POST") {
      sent.push({ path: pathname, body: String(init.body) });
      waiting.delete(/^\/v1\/approvals\/(.+)\/resolve$/.exec(pathname)?.[1] ?? "");
    }
    return Promise.resolve(Response.json(answer(pathname, searchParams.get("bucket"))));
  });
  return sent;
};

const mounted = HtmlPlay.make(App, Router.props(WorkbenchRoute));

/** Opens the workbench at an address, and does `use` with it. */
export const inWorkbench = <A, E>(url: string, use: (play: Effect.Success<typeof mounted>) => Effect.Effect<A, E, Effect.Services<typeof mounted>>) =>
  mounted.pipe(
    Effect.flatMap(use),
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(Router.memory({ routes: WorkbenchRoute, url }), WorkbenchServicesLayer.pipe(Layer.provide(ControlPlaneClientLive)), TestHtmlHost.layer()).pipe(
        Layer.provideMerge(TestHost.layer()),
      ),
    ),
    Effect.runPromise,
  );
