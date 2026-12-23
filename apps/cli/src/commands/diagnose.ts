/** `factorify diagnose`: why one run is where it is, or whether everything is set up. */
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { counted, type Finding, type RunDiagnosis, SystemDiagnosisSchema } from "@factorify/application/control-plane/schemas";
import { Effect } from "effect";
import { type Command, printed } from "./command";
import { doing, findRun, isOver } from "./runs";

const finding = ({ text, details = [], todo }: Finding): string =>
  [text, ...details.map((line) => `  ${line}`), ...(todo === undefined ? [] : [`  To do: ${todo}`])].join("\n");

export const describeFindings = ({ findings }: RunDiagnosis): string => findings.map(finding).join("\n\n");

/** Which run it is, on a line. */
export const headOf = ({ id, title, factoryId, workflow }: RunDiagnosis["run"]): string =>
  `${id}  "${title}"  (${factoryId}${workflow === null ? "" : `, ${workflow}`})`;

const describeRun = (diagnosis: RunDiagnosis): string => {
  const { run } = diagnosis;
  return `${headOf(run)}${isOver(run) ? "" : `\n${doing(run)}`}\n\n${describeFindings(diagnosis)}`;
};

const check = ({ text, details = [], todo }: Finding): string =>
  [
    `${todo === undefined ? "ok" : "!!"}  ${text}`,
    ...details.map((line) => `      ${line}`),
    ...(todo === undefined ? [] : [`    To do: ${todo}`]),
  ].join("\n");

export const diagnose: Command = {
  usage: [
    "Usage: factorify diagnose [<run>] [--json]",
    "",
    "With a run's id, or the beginning of one: why it is not moving or why it failed, and what to do about it.",
    "Without one: whether everything is set up. It ends with 1 when something needs doing.",
  ],
  takes: { words: [0, 1], values: [], switches: ["json"] },
  run: Effect.fnUntraced(function* ({ words: [typed], switches }, { plane }) {
    if (typed !== undefined) {
      const { text, value } = yield* findRun(plane, typed);
      return printed(switches.has("json") ? text : describeRun(value));
    }
    const { text, value } = yield* plane.askAs(cp.admin.diagnoseSystem, {}, SystemDiagnosisSchema);
    const todos = value.checks.filter(({ todo }) => todo !== undefined).length;
    const exitCode = todos > 0 ? 1 : 0;
    if (switches.has("json")) return printed(text, exitCode);
    const end = todos === 0 ? "Nothing needs doing." : `${counted(todos, "thing")} to do.`;
    return printed([...value.checks.map(check), "", end].join("\n"), exitCode);
  }),
};
