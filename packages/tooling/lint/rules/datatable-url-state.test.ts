import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";
import { resolve } from "node:path";
import rule from "./datatable-url-state.mjs";

RuleTester.describe = describe;
RuleTester.it = it;
const root = process.cwd();
const filename = resolve(root, "apps/workbench/src/features/runs/runs-table.ts");
const URL_STATE = "import { readTableUrlState } from '@wb/lib/table-url-state'; const url = readTableUrlState(h.props);";
const table = (from: string) =>
  `DataTable(h, { rows, columns, search: { value: ${from}.q, onInput }, sort: { sortKey: ${from}.sortKey, sortDir: ${from}.sortDir, onSort }, pagination: { mode: 'offset', page: ${from}.page, pageSize: 25, totalCount } });`;

new RuleTester({ cwd: root }).run("datatable-url-state", rule, {
  valid: [
    { filename, code: `${URL_STATE} ${table("url")}` },
    { filename, code: "const page = model.page; List(h, { pagination: { page: model.page } });" },
    { filename: resolve(root, "apps/workbench/src/components/data-table.ts"), code: table("model") },
    { filename: resolve(root, "apps/workbench/src/features/runs/runs-table.test.ts"), code: table("model") },
  ],
  invalid: [
    { filename, code: `${URL_STATE} ${table("model")}`, errors: ["value", "sortKey", "sortDir", "page"].map(() => ({ messageId: "localModelTableState" })) },
    { filename, code: "DataTable(h, { rows, columns });", errors: [{ messageId: "missingUrlNavigation" }] },
  ],
});
