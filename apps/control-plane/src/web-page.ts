/** The workbench's page, served from the folder it was built into. */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { BUILD_PAGE } from "@factorify/application/control-plane/schemas";
import { BASE_SECURITY_HEADERS } from "./http-security";

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".mp4": "video/mp4",
  ".woff2": "font/woff2",
};

const escapeHtml = (text: string): string => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const notBuilt = (folder: string): string => `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>The workbench is not built | Factorify</title>
<style>
  :root { color-scheme: light dark }
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 42rem; margin: 4rem auto; padding: 0 1rem }
  pre { padding: 0.75rem 1rem; border: 1px solid; border-radius: 0.5rem; overflow-x: auto }
</style>
<h1>The workbench is not built</h1>
<p>The control plane is running, but there is no page in <code>${escapeHtml(folder)}</code>.</p>
<p>Build it in the Factorify checkout on this machine, then reload. Nothing has to be restarted.</p>
<pre>${BUILD_PAGE}</pre>
</html>
`;

/**
 * The page in `folder`, looked up again at each request: it may be built, or replaced by a newer one,
 * while the control plane runs. Without a folder there is no page to miss.
 */
export const makeWebPage = (folder: string | undefined) => {
  const isBuilt = (): boolean => folder !== undefined && existsSync(join(folder, "index.html"));

  /** Answers with a file of the page, or with the page itself for a path of the workbench. False when there is no such file or path. */
  const serve = (method: string, pathname: string, res: ServerResponse): boolean => {
    if (folder === undefined) return false;
    // API and health paths never fall back to the page: an unknown one is a JSON 404.
    if (/^\/(?:v1|health)(?:\/|$)/.test(pathname)) return false;
    const send = (status: number, type: string, body: Buffer) => {
      res.writeHead(status, { ...BASE_SECURITY_HEADERS, "Content-Type": type, "Content-Length": String(body.byteLength) });
      res.end(method === "HEAD" ? undefined : body);
      return true;
    };
    if (!isBuilt()) return send(503, "text/html; charset=utf-8", Buffer.from(notBuilt(folder)));
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return false;
    }
    const root = realpathSync(folder);
    const candidate = resolve(root, decoded.replace(/^\/+/, "") || "index.html");
    let target = join(root, "index.html");
    if (candidate.startsWith(`${root}${sep}`) && existsSync(candidate) && statSync(candidate).isFile()) {
      const real = realpathSync(candidate);
      if (real.startsWith(`${root}${sep}`)) target = real;
    } else if (decoded.startsWith("/assets/")) return false;
    return send(200, MIME_BY_EXT[extname(target)] ?? "application/octet-stream", readFileSync(target));
  };

  return { isBuilt, serve };
};
