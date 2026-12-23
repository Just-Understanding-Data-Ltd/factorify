import { describe, expect, it } from "vitest";
import { complaintIn, deviceCodeIn, signInLinkIn } from "./sign-in-output";

const ESC = String.fromCharCode(27);

describe("the link to sign in at", () => {
  it("is the first on one of the provider's own sites, without the colours and the full stop around it", () => {
    const said = `See https://example.com/help or open ${ESC}[4mhttps://accounts.example.org/o/auth?client_id=1&state=x${ESC}[0m.`;
    expect(signInLinkIn(said, ["example.org"])).toBe("https://accounts.example.org/o/auth?client_id=1&state=x");
    expect(signInLinkIn(said, ["example.net"])).toBeUndefined();
  });
});

describe("the code to enter on the sign-in page", () => {
  it("is what a program shows beside its link, or else puts into it", () => {
    expect(deviceCodeIn(`Open https://auth.example.org/device and enter ${ESC}[94mABCD-12345${ESC}[0m`)).toBe("ABCD-12345");
    expect(deviceCodeIn("Open https://view.example.org/start/#/device?user_code=WXYZ-7890\n")).toBe("WXYZ-7890");
  });

  // A link is full of random letters, and a part of them was shown as a code to enter.
  it("is not any other part of a link", () => {
    expect(deviceCodeIn("https://accounts.example.org/auth?state=9f-ABCD-EFGH-x&code_challenge=QRST-UVWX")).toBeUndefined();
  });
});

describe("why a sign-in failed", () => {
  const said = (stdout: string, stderr = "") => ({ stdout, stderr });

  it("is what the program complained of last, in its own words", () => {
    expect(complaintIn(said("Paste the code and press Enter:", 'Error: token exchange failed: oauth2: "server_error"\n'))).toBe('token exchange failed: oauth2: "server_error"');
    expect(complaintIn(said(`Waiting...\r${ESC}[31m✖ Login failed: no such account.${ESC}[0m\n\n`))).toBe("Login failed: no such account");
    expect(complaintIn(said("", "Error: first\nretrying\nError: second\n    at main (index.js:1:2)\n"))).toBe("second");
  });

  it("says what a word for programmers means", () => {
    expect(complaintIn(said("", 'Error: token exchange failed: oauth2: "invalid_grant" "Bad Request"\n'))).toBe(
      'token exchange failed: oauth2: "invalid_grant" "Bad Request". The code is wrong, too old or was used before',
    );
  });

  it("is not known when the program did not complain", () => {
    expect(complaintIn(said("Open this link to sign in:\nhttps://accounts.example.org/auth\n"))).toBeUndefined();
    expect(complaintIn(said(""))).toBeUndefined();
  });

  it("holds no code, no token and no more of a link than its page", () => {
    const token = "ya29aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789";
    const line = `Error: could not trade 4/0AbCdEf for ${token}, see https://accounts.example.org/help?session=secret#at`;
    expect(complaintIn(said("", line), "4/0AbCdEf")).toBe("could not trade … for …, see https://accounts.example.org/help");
    expect(complaintIn(said("", `Error: failed ${"so long ".repeat(200)}`))?.length).toBeLessThanOrEqual(300);
  });
});
