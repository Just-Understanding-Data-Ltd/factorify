import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  checkFileForHardcodedSecrets,
  scanHardcodedSecrets,
} from "./secrets";

const FAKE_CF_ACCOUNT = ["0123abcd", "4567ef01", "89ab2345", "cdef6789"].join(
  "",
);

it("catches a hardcoded 32-character Cloudflare account id near a name that says so", () => {
  for (const source of [
    `const accountId =\n  process.env.CLOUDFLARE_ACCOUNT_ID ??\n  config.account_id ??\n  "${FAKE_CF_ACCOUNT}";\n`,
    `{\n  "account_id": "${FAKE_CF_ACCOUNT}"\n}\n`,
  ])
    expect(checkFileForHardcodedSecrets("apps/control-plane/src/index.ts", source)).toEqual([
      expect.stringContaining("hardcoded Cloudflare account_id literal"),
    ]);
  expect(checkFileForHardcodedSecrets("apps/cli/src/ids.ts", `const id = "${FAKE_CF_ACCOUNT}";\n`)).toEqual([]);
});

it("catches live provider secrets and allows placeholder IDs, env vars and op:// references", () => {
  const fakeStripe = ["sk", "live", "AbCdEfGhIjKlMnOpQrStUvWx"].join("_");
  expect(
    checkFileForHardcodedSecrets(
      "apps/control-plane/src/keys.ts",
      `const key = "${fakeStripe}";`,
    ),
  ).toEqual([expect.stringContaining("Stripe live secret key")]);

  expect(
    checkFileForHardcodedSecrets(
      "apps/control-plane/src/keys.ts",
      `const accountId = "00000000000000000000000000000001";\n`,
    ),
  ).toEqual([]);

  expect(
    checkFileForHardcodedSecrets(
      "apps/cli/src/provision.ts",
      `const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();\nconst secret = "op://api-keys/Cloudflare/token";\n`,
    ),
  ).toEqual([]);
});

it("scans a repository, leaving out test files", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "agent-kit-secrets-"));
  try {
    await mkdir(join(fixture, "apps/cli/src"), { recursive: true });
    for (const file of ["provision.ts", "provision.test.ts"])
      await writeFile(join(fixture, "apps/cli/src", file), `const accountId = "${FAKE_CF_ACCOUNT}";\n`);
    expect(await scanHardcodedSecrets(fixture)).toEqual([expect.stringContaining("apps/cli/src/provision.ts:1:")]);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});
