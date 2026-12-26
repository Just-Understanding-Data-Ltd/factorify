import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { beforeEach, describe, it, vi } from "vitest";
import { toast, ToastProvider } from "../../components/ui/sonner";
import { refresh } from "../../lib/queries";
import { navigatePush, WorkbenchRoute } from "../../lib/routes";
import type { PacingState, ProviderCredentialView } from "../../lib/types";
import { anyAnswer, button } from "../../testing";
import { busy, limitsLeft, providerView, WEEKLY } from "../../testing/fixtures";
import { ProviderPacingCard } from "./components/provider-pacing-card";
import { SetPacingCommand } from "./queries";

type Paces = PacingState["providers"][number]["paces"];

const { text } = Locator;
const { role } = HtmlLocator;
const CLOCK = "workbench/PacingClock";
/** A Wednesday, so many minutes after noon. */
const clockSays = (minutes: number) => ({ _tag: "Ticked" as const, now: Date.parse("2026-12-23T12:00:00Z") + minutes * 60_000 });
beforeEach(() => void vi.stubEnv("TZ", "UTC"));

const claude = providerView("claude", { displayName: "Claude Code", protocol: "claude-agent-rpc", remaining: limitsLeft([WEEKLY]) });
const codex = providerView("codex", { displayName: "Codex", protocol: "codex-app-server", remaining: limitsLeft([WEEKLY]) });

const PACING: PacingState = { enabled: true, reserveFloorPct: 5, providers: [] };
const card = (pacing: Partial<PacingState>, providers: ReadonlyArray<ProviderCredentialView> = [claude]) =>
  HtmlScene.start(ProviderPacingCard, {})
    .loaded("pacing", { ...PACING, ...pacing })
    .loaded("providers", providers)
    .subscription(CLOCK, clockSays(0));
const paces = (providerId: string, ...told: Paces) => ({ providerId, paces: told });
/** The row of one agent. */
const agent = (name: string) => Locator.make(`the row of ${name}`, (root) => Locator.all(root, Locator.attr("data-provider", name)));

describe("what is left of the limits of the agents", () => {
  it("is shown for each agent that has any, with what pacing does to its arms", () => {
    const told = [paces("claude", { models: null, effect: "less" }), paces("codex", { models: null, effect: "more" })];
    card({ providers: told }, [claude, codex, providerView("pi", { displayName: "Pi" })])
      .expect(agent("claude")).toHaveText(/^Claude Code\s*Pacing chooses its arms less often, so that what is left lasts\..*50% left/)
      .expect(agent("codex")).toHaveText(/^Codex\s*Pacing chooses its arms more often, because there is plenty left\./)
      .expect(text("Pi")).toBeAbsent();
    card({ enabled: false, providers: told }, [claude, codex])
      .expect(agent("claude")).toHaveText(/Pacing would choose its arms less often, so that what is left lasts\./)
      .expect(agent("codex")).toHaveText(/Pacing would choose its arms more often, because there is plenty left\./);
  });

  it("says until when the arms of an agent are left out, if its limits say", () => {
    const until = "2026-12-25T07:00:00Z";
    card({ providers: [paces("claude", { models: null, effect: "left_out", until })] })
      .expect(text("Pacing leaves its arms out until Friday at 07:00, unless there is no other to choose.")).toExist();
    card({ enabled: false, providers: [paces("claude", { models: null, effect: "left_out" })] })
      .expect(text("Pacing would leave its arms out for now, unless there is no other to choose.")).toExist();
  });

  it("tells the kinds of model of an agent apart, where pacing does", () => {
    card({ providers: [paces("claude", { models: null, effect: "usual" }, { models: "Opus", effect: "less" })] })
      .expect(agent("claude")).toHaveText(/Pacing chooses arms with Opus less often, so that what is left lasts\.\s*Pacing chooses its other arms as often as usual\./);
  });

  it("does not go by what was told too long ago", () => {
    const old = { ...claude, remaining: limitsLeft([WEEKLY], { reportedAt: "2026-12-23T09:00:00Z", isCurrent: false }) };
    card({ providers: [paces("codex", { models: null, effect: "usual" })] }, [old, codex])
      .expect(agent("claude")).toHaveText(/Pacing leaves its arms alone until a worker tells of it again\..*Last heard of 3 hours ago/);
  });

  it("leaves out an agent that is turned off", () => {
    card({}, [codex, { ...claude, enabled: false }]).expect(agent("claude")).toBeAbsent().expect(agent("codex")).toExist();
  });

  it("is read again every minute, so that what the page says stays true", () => {
    const at = { ...claude, remaining: limitsLeft([{ ...WEEKLY, resetsAt: "2026-12-24T07:00:00Z" }]) };
    card({}, [at])
      .expect(text("tomorrow at 07:00")).toExist()
      .subscription(CLOCK, clockSays(12 * 60 + 1)).expectHas(refresh("providers"))
      .expect(text("today at 07:00")).toExist();
  });

  it("can be read again when that failed", () => {
    HtmlScene.start(ProviderPacingCard, {}).loadFailed("pacing", busy).loaded("providers", []).click(button("Try again")).expectHas(refresh("providers"));
  });
});

describe("where pacing has nothing to choose", () => {
  const NOTHING = "Pacing changes nothing here: within each factory, either all arms use up these limits or none do.";
  const YET = "There is nothing to choose between yet: within each factory, all arms use up the same limits. Choose \"Try other agents\" beside an arm above to make one that uses another.";

  it("is said of the agent, or once when it is so for all of them", () => {
    card({ providers: [paces("claude"), paces("codex", { models: null, effect: "usual" })] }, [claude, codex])
      .expect(agent("claude")).toHaveText(new RegExp(NOTHING))
      .expect(text(YET)).toBeAbsent();
    card({ providers: [paces("claude"), paces("codex")] }, [claude, codex]).expect(text(NOTHING)).toBeAbsent().expect(text(YET)).toExist();
  });

  it("says what to do while no limit is known", () => {
    for (const providers of [[], [providerView("claude"), { ...codex, remaining: limitsLeft([]) }]]) {
      card({}, providers)
        .expect(text("No limits are known yet")).toExist()
        .expect(text("The line on a bar")).toBeAbsent()
        .expect(text(YET)).toBeAbsent()
        .click(button("Open Providers")).expectHas(navigatePush(WorkbenchRoute.Providers({ search: {} })));
    }
  });
});

describe("the switch of pacing", () => {
  const pacing = role("switch", { name: "Pacing" });
  const set = (enabled: boolean) => SetPacingCommand.make({ enabled }).pipe(anyAnswer);

  it("shows whether it is on, and turns it on or off for the next run", () => {
    for (const [enabled, title] of [[true, "Pacing is on"], [false, "Pacing is off"]] as const) {
      card({ enabled: !enabled }).expect(pacing).toBeChecked(!enabled).click(pacing).expectHas(set(enabled))
        .resolve(SetPacingCommand, { ok: true, enabled, reserveFloorPct: 5 })
        .expect(pacing).toBeChecked(!enabled)
        .loaded("pacing", { ...PACING, enabled })
        .expect(pacing).toBeChecked(enabled)
        .sent(ToastProvider, toast.success({ id: "pacing", title, description: "It counts from the next run on" }));
    }
  });

  it("does not look on before it is, and says why when it cannot be", () => {
    card({ enabled: false }).click(pacing)
      .expect(pacing).toBeChecked(false)
      .fail(SetPacingCommand, busy)
      .expect(pacing).toBeChecked(false)
      .expect(role("alert")).toHaveText("Busy")
      .click(pacing).expect(role("alert")).toBeAbsent();
  });

  // One that was disabled for that moment lost the keyboard's focus, and the next press of a key did nothing.
  it("can be used all the time while it is being turned on", () => {
    card({ enabled: false }).click(pacing).expectHas(set(true)).expect(pacing).toBeDisabled(false);
  });

  it("says how much of each limit is kept back, if any is", () => {
    card({ reserveFloorPct: 12 }).expect(text("The last 12% of each is kept back.")).toExist();
    card({ reserveFloorPct: 0 }).expect(text("is kept back")).toBeAbsent();
    const own = (floorPct: number) => ({ ...claude, reserve: { floorPct, isOwn: true, isKept: true } });
    card({}, [own(20), codex])
      .expect(text("The last 5% of each is kept back, unless something else is set for it.")).toExist()
      .expect(agent("claude")).toHaveText(/Its last 20% is kept back\./)
      .expect(agent("codex")).toHaveText(/^(?!.*kept back)/s);
    card({}, [own(0)]).expect(agent("claude")).toHaveText(/Nothing of it is kept back\./);
  });
});
