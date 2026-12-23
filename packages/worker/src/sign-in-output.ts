/** What an agent's own login program prints, read for the person who signs in: where to go, what to enter there, and why it failed. */

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const ANSI_ESCAPE = new RegExp(`${ESC}(?:\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|\\[[0-9;?]*[ -/]*[@-~])`, "gu");
const LINK = /https:\/\/\S+/gu;
const TRAILING_PUNCT = /[.,;:!?)>\]"']+$/u;
const DEVICE_CODE = /\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/u;
const LONGEST_LINE = 300;

const withoutColours = (text: string): string => text.replace(ANSI_ESCAPE, "");
const linksIn = (text: string): ReadonlyArray<string> => Array.from(withoutColours(text).matchAll(LINK), ([link]) => link.replace(TRAILING_PUNCT, ""));

const isOn = (hostname: string, sites: ReadonlyArray<string>): boolean => sites.some((site) => hostname === site || hostname.endsWith(`.${site}`));

/** The first link that is on one of these sites. */
export const signInLinkIn = (text: string, sites: ReadonlyArray<string>): string | undefined =>
  linksIn(text).find((link) => {
    if (link.length > 4096 || !URL.canParse(link)) return false;
    const { username, password, hostname } = new URL(link);
    return username === "" && password === "" && isOn(hostname, sites);
  });

/** The code to enter on the sign-in page. A link is full of random letters, so there it counts only by its name. */
export const deviceCodeIn = (text: string): string | undefined =>
  DEVICE_CODE.exec(withoutColours(text).replace(LINK, " "))?.[1] ??
  linksIn(text).flatMap((link) => /[?&]user_code=([A-Z0-9-]+)/u.exec(link)?.[1] ?? [])[0];

const COMPLAINT = /\b(?:error|fail(?:ed|ure|s)?|invalid|incorrect|wrong|denied|refused|rejected|expired|unauthori[sz]ed|forbidden|cancell?ed|timed? ?out|unable|cannot|can't|couldn't|could not|not (?:found|valid|supported|signed|logged))\b/iu;

/** What some words mean that only a programmer knows. */
const MEANINGS: ReadonlyArray<readonly [word: string, meaning: string]> = [["invalid_grant", "The code is wrong, too old or was used before"]];

interface Said {
  readonly stdout: string;
  readonly stderr: string;
}

/** What a program printed, line by line, without what must not be kept or shown: the pasted code, tokens, and more of a link than its page. */
const linesOf = ({ stdout, stderr }: Said, pasted: string | undefined): ReadonlyArray<string> =>
  [stdout, stderr].flatMap((text) =>
    withoutColours(text)
      // A line that is drawn over itself, such as "Waiting...", ends with \r alone.
      .split(/[\r\n]+/u)
      .map((line) =>
        (pasted === undefined || pasted.length < 4 ? line : line.replaceAll(pasted, "…"))
          .replace(LINK, (link) => link.replace(/[?#].*$/u, ""))
          .replace(/[\w-]{32,}/gu, "…")
          .replace(/\p{Cc}/gu, " ")
          .trim(),
      )
      .filter((line) => line !== ""),
  );

export const lastLineOf = (said: Said, pasted?: string): string | undefined => linesOf(said, pasted).at(-1)?.slice(0, LONGEST_LINE);

/** Why a program could not sign in, in its own words: what it complained of last. Undefined when it did not complain. */
export const complaintIn = (said: Said, pasted?: string): string | undefined => {
  const words = linesOf(said, pasted)
    .filter((line) => COMPLAINT.test(line))
    .at(-1)
    ?.replace(/^[^\p{L}\p{N}"'(<]+/u, "")
    .replace(/^(?:error|fatal)\s*:\s*/iu, "")
    .slice(0, LONGEST_LINE)
    .replace(/[\s.:!]+$/u, "");
  const meaning = MEANINGS.find(([word]) => words?.includes(word))?.[1];
  return meaning === undefined ? words : `${words}. ${meaning}`;
};
