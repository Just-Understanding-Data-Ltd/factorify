/** The time zones that there are to choose from, each as a person looks for it. */
import { Schema } from "effect";

/** Browsers list some cities under a name that they no longer have. The control plane knows them by both. */
const CALLED_NOW: Readonly<Record<string, string>> = {
  "Africa/Asmera": "Africa/Asmara",
  "America/Buenos_Aires": "America/Argentina/Buenos_Aires",
  "America/Catamarca": "America/Argentina/Catamarca",
  "America/Coral_Harbour": "America/Atikokan",
  "America/Cordoba": "America/Argentina/Cordoba",
  "America/Godthab": "America/Nuuk",
  "America/Indianapolis": "America/Indiana/Indianapolis",
  "America/Jujuy": "America/Argentina/Jujuy",
  "America/Louisville": "America/Kentucky/Louisville",
  "America/Mendoza": "America/Argentina/Mendoza",
  "Asia/Calcutta": "Asia/Kolkata",
  "Asia/Katmandu": "Asia/Kathmandu",
  "Asia/Rangoon": "Asia/Yangon",
  "Asia/Saigon": "Asia/Ho_Chi_Minh",
  "Atlantic/Faeroe": "Atlantic/Faroe",
  "Etc/UTC": "UTC",
  "Europe/Kiev": "Europe/Kyiv",
  "Pacific/Enderbury": "Pacific/Kanton",
  "Pacific/Ponape": "Pacific/Pohnpei",
  "Pacific/Truk": "Pacific/Chuuk",
};
const nameNow = (zone: string): string => CALLED_NOW[zone] ?? zone;
const FORMERLY = new Map(Object.entries(CALLED_NOW).map(([before, now]) => [now, before]));

/** What people call the time of a zone, "Pacific Time", or nothing for a zone that the browser does not know. */
const calledTime = (zone: string): string => {
  try {
    return new Intl.DateTimeFormat("en", { timeZone: zone, timeZoneName: "longGeneric" }).formatToParts().find(({ type }) => type === "timeZoneName")?.value ?? "";
  } catch {
    return "";
  }
};

export const ZoneChoiceSchema = Schema.Struct({
  value: Schema.String,
  city: Schema.String,
  /** What its time is called. */
  known: Schema.String,
  /** All that it is found by: its region and its city, what its time is called, and what the city was called before. */
  label: Schema.String,
});
export type ZoneChoice = typeof ZoneChoiceSchema.Type;

/** The zone of the reader's own clock. */
export const ownZone = (): string => nameNow(Intl.DateTimeFormat().resolvedOptions().timeZone);

/** Every time zone: the reader's own first, then UTC and the chosen one, then the others by name. */
export const zoneChoices = (own: string, chosen: string): ReadonlyArray<ZoneChoice> => {
  // Asked by the name that the browser has for each.
  const listed = new Map(Intl.supportedValuesOf("timeZone").map((zone) => [nameNow(zone), calledTime(zone)]));
  return [...new Set([own, "UTC", chosen, ...[...listed.keys()].sort()])].map((value) => {
    const known = listed.get(value) ?? calledTime(value);
    return { value, city: value.replaceAll("_", " ").split("/").at(-1) ?? value, known, label: [value, known, FORMERLY.get(value) ?? ""].join(" ") };
  });
};

/** As it is compared: without accents, and with the parts of `America/New_York` as words. */
const plain = (text: string): string => text.normalize("NFD").replaceAll(/\p{Mark}/gu, "").replaceAll(/[\s/_]+/g, " ").trim().toLowerCase();

/**
 * The zones that fit what somebody typed, the likeliest first: "india" is what one calls the time of Kolkata, then
 * the start of Indianapolis, and only then the region of the other towns in Indiana.
 */
export const zonesFor = (zones: ReadonlyArray<ZoneChoice>, typed: string): ReadonlyArray<ZoneChoice> => {
  const wanted = plain(typed);
  const words = wanted.split(" ");
  const fitOf = ({ city, known, label }: ZoneChoice): number => {
    const names = [plain(city), plain(known)];
    const all = plain(label);
    return [
      names.some((name) => `${name} `.startsWith(`${wanted} `)),
      names.some((name) => name.startsWith(wanted)),
      names.some((name) => name.includes(` ${wanted}`)),
      words.every((word) => all.includes(word)),
    ].indexOf(true);
  };
  return wanted === ""
    ? zones
    : zones.map((zone) => ({ zone, fit: fitOf(zone) })).filter(({ fit }) => fit >= 0).sort((a, b) => a.fit - b.fit).map(({ zone }) => zone);
};
