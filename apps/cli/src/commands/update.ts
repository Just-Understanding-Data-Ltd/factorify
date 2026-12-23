/** `factorify update`: here, on the other machines, or only a look at what is behind. */
import { Effect } from "effect";
import { oneAtATime } from "../machine/checkout";
import { type Command, misuse, printed } from "./command";
import { updateAll } from "./update-all";
import { checkOf, describeCheck, encodeCheck, look } from "./update-check";
import { updateHere } from "./update-here";

export const update: Command = {
  usage: [
    "Usage: factorify update [--to <commit>] [--services <names>] [--verticals <names>] [--now]",
    "       factorify update --check [--to <commit>] [--json]",
    "       factorify update --all [--check] [--to <commit>] [--now]",
    "",
    "Brings this checkout to the newest version: installs its packages, builds the workbench's page, and checks that every",
    "vertical still loads. Then it lets this machine's workers finish what they hold, copies the database, restarts the",
    "services, and waits until they are back with the new version. When something fails before the restart, everything",
    "is put back as it was. It says how to go back in the end.",
    "",
    "  --to <commit>        That version instead of the newest one. This is also the way back, and it keeps the database as",
    "                       it is. When that is too new for the older version, it says so and changes nothing",
    "  --now                Do not wait for what the workers hold: that carries on from its last finished step",
    "  --services <names>   Restart exactly these, such as worker,control-plane. Default: those that run from this checkout",
    "  --verticals <names>  You changed these: they have to load, and the services restart also when nothing else is new",
    "  --check              Change nothing and say what is behind. It ends with 1 when something is",
    "  --all                On each of the [[machines]] in config.toml instead, over ssh and one after the other. The verticals",
    "                       that it lists for a machine are copied there first",
  ],
  takes: { words: [0, 0], values: ["to", "services", "verticals"], switches: ["all", "check", "json", "now"] },
  run: (line, context) => {
    const { switches } = line;
    if (switches.has("json") && !switches.has("check")) return Effect.fail(misuse("--json goes with --check"));
    if (switches.has("all")) return updateAll(line, context);
    if (!switches.has("check")) return oneAtATime(context.machine, updateHere(line, context));
    return Effect.map(look(context, line), (found) => {
      const check = checkOf(context.machine, found);
      return printed(switches.has("json") ? encodeCheck(check) : describeCheck(check, found.target.name), check.isCurrent ? 0 : 1);
    });
  },
};
