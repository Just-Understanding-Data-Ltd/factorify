import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

// The page the control plane serves as the workbench. A review's own surface runs scripts in a frame. It can't reach the workbench, but it could take itself to another
// address, and what it was told about the run with it. The page forbids every frame that is loaded from an address.
it("lets nothing be loaded into a frame from an address, which a surface drawn from srcdoc is not", () => {
  const page = readFileSync(fileURLToPath(new URL("../../workbench/index.html", import.meta.url)), "utf8");
  expect(page).toContain(`<meta http-equiv="Content-Security-Policy" content="frame-src 'none'" />`);
  expect(page.indexOf("Content-Security-Policy")).toBeLessThan(page.indexOf("<script"));
});
