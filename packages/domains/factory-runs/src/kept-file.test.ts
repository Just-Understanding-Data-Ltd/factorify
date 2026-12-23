import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "@factorify/testing/testing";
import { expect, it, onTestFinished } from "vitest";
import { giveName } from "./kept-file";

it("gives a file its name also in a folder that cannot be opened to write the name through", () => {
  const folder = join(tempDir(), "drop");
  mkdirSync(folder);
  writeFileSync(join(folder, "a.part"), "a picture");
  chmodSync(folder, 0o300);
  onTestFinished(() => chmodSync(folder, 0o700));
  giveName(join(folder, "a.part"), join(folder, "a.png"));
  expect(existsSync(join(folder, "a.png"))).toBe(true);
});
