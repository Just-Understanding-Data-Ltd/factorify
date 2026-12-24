/** Two results side by side at an address of their own: two that were picked by hand, or an answer to look back at. */
import { Schema } from "effect";
import { Head, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { RunComparison } from "@wb/features/review/components/run-comparison";
import { PageTitle } from "@wb/components/shared/page-title";
import { ComparisonQuery } from "@wb/features/review/queries";
import { lastLoaded } from "@wb/lib/results";
import { navigatePush, WorkbenchRoute } from "@wb/lib/routes";

const Message = UiSchema.TaggedEnum({ WentOn: {} });

export const ComparisonPage = Html.component({
  name: "ComparisonPage",
  props: Schema.Struct({ comparisonId: Schema.String }),
  model: Schema.Struct({}),
  message: Message,
  queries: { comparison: { query: ComparisonQuery, args: ({ props }) => props } },
}).make({
  init: () => ({}),
  head: () => [Head.title("Comparison · Factorify")],
  update: { WentOn: ($) => $.run(navigatePush(WorkbenchRoute.Annotate({ search: {} }))) },
  view: (h) => {
    const { factoryId, title } = lastLoaded(h.queries.comparison) ?? { factoryId: "", title: null };
    return h.div.class("space-y-4").children(
      PageTitle(h, { title: title ?? "Two results", text: factoryId }),
      RunComparison(h, { props: h.props, onEmit: { WentOn: () => Message.WentOn(), WantedNew: () => Message.WentOn() } }),
    );
  },
});
