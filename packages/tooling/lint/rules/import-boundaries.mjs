// @ts-check
import { relative, resolve, sep } from "node:path";
import { domainPackageNames, fileContext, importVisitors, workspacePackage } from "../context.mjs";

/** What each package besides the domains lets others import. A domain, `@domains/<name>`, offers its root, /schema and /api. */
const PUBLIC_ENTRIES = new Set([
  "@factorify/runtime",
  "@factorify/config",
  // The settings of config.toml as a schema. It runs in a browser, and the rest of the package needs Node.
  "@factorify/config/schema",
  "@factorify/testing",
  // Writing typed workflows, and the engine that runs them.
  "@factorify/sdk",
  "@factorify/sdk/engine",
  // What a worker and the control plane say to each other: schemas only.
  "@factorify/sdk/protocol",
  // How agents are set and what an arm makes of that. Plain data and pure rules.
  "@factorify/sdk/settings",
  // The page a run is reviewed on, and what such pages are put together from.
  "@factorify/sdk/review",
  // What a factory may opt in to, as `defineFactory` takes it and the control plane reads it. Schemas only.
  "@factorify/sdk/factory-settings",
  // The built-in workflow that proposes better instructions, for the control plane that asks and the worker that does it.
  "@factorify/optimizer",
  // What a proposal is made from and answers with. Schemas only.
  "@factorify/optimizer/proposal",
  // Models that make images, video and audio, and the machine side of asking them.
  "@factorify/media-core",
  "@factorify/media-core/node",
  "@factorify/media-elevenlabs",
  // The control plane's application layer: its store and every use case. Server only.
  "@factorify/application/control-plane",
  // What the worker needs to execute claimed runs, without the store.
  "@factorify/application/control-plane/worker",
  // The worker, which apps start. It reaches the control plane over HTTP only.
  "@factorify/worker",
  // Safe in a browser: the wire schemas, and the use-case catalog with its typed client and MCP tools.
  "@factorify/application/control-plane/schemas",
  "@factorify/application/control-plane/catalog",
  // What every agent provider is, and the names of the built-in ones. Neither starts anything.
  "@factorify/provider-core",
  "@factorify/provider-core/model",
  // Ends a program when whoever started it is gone.
  "@factorify/provider-core/guard",
  "@factorify/provider-registry/catalog",
]);
/** What runs agents on this machine. Only a worker does. */
const AGENT_RUNNERS = new Set(["@factorify/provider-registry", "@factorify/provider-core/node"]);
/** What a browser may load. browser-entries.test.ts follows their imports. */
export const BROWSER_ENTRIES = new Set([
  "@factorify/provider-core/model",
  "@factorify/sdk/protocol",
  "@factorify/sdk/review",
  "@factorify/sdk/settings",
  "@factorify/sdk/factory-settings",
  "@factorify/application/control-plane/schemas",
  "@factorify/application/control-plane/catalog",
  "@factorify/provider-registry/catalog",
]);
/**
 * What each package beneath the domains may import of ours. One that is not listed may import nothing, so a new
 * package gets its place here. Providers have a rule of their own, isOpenToProvider.
 * @type {ReadonlyMap<string | undefined, readonly string[]>}
 */
const BENEATH = new Map([
  ["packages/config", []],
  ["packages/runtime", []],
  ["packages/testing", []],
  ["packages/media/core", []],
  ["packages/media/elevenlabs", ["@factorify/media-core"]],
  ["packages/sdk", ["@factorify/media-core", "@factorify/provider-core"]],
  ["packages/optimizer", ["@factorify/sdk"]],
]);
const PLACED_ELSEWHERE = /^packages\/(?:application|domains|providers|tooling|worker)\//;
/** A package of this workspace, and the entry of it that is imported. */
const OURS = /^(@(?:factorify|domains)\/[^/]+)(?:\/(.*))?$/;
const TEST_FILE = /\.test\.[cm]?tsx?$|\/testing\.ts$/;
const TEST_HELPER = /^@factorify\/provider-testing$|(?:^|\/)testing(?:\.[cm]?[jt]s)?$/;

/**
 * What a package under packages/providers may import of the rest of the workspace.
 * @param {string} provider its folder
 * @param {string} path
 * @param {string} specifier
 */
const isOpenToProvider = (provider, path, specifier) => {
  const [name, entry] = /^@factorify\/provider-([^/]+)(\/.+)?$/.exec(specifier)?.slice(1) ?? [];
  if (name === undefined || name === provider) return false;
  if (provider === "core") return false;
  if (name === "core") return entry === undefined || entry === "/node";
  if (provider === "testing" || name === "registry") return false;
  // The names are for the control plane and the browser, so they come without the providers themselves.
  if (provider === "registry") return entry === (path.endsWith("/catalog.ts") ? "/info" : undefined);
  return name === "acp" && entry === undefined;
};

/** @type {import('../types.ts').Rule} */
const rule = {
  meta: {
    type: "problem",
    schema: [],
    docs: {
      description:
        "Keep the layers one way (apps, then application, then domains, then the packages beneath them), packages behind their public entries, and server code out of the browser.",
    },
    messages: {
      testing: "Production code cannot import test helpers: {{specifier}}.",
      domain:
        "Apps and the worker reach domains only through @factorify/application. Import what {{specifier}} provides from there, adding a use case or re-export if it is missing.",
      store: "A worker has no database: import what it needs from @factorify/application/control-plane/worker, not {{specifier}}.",
      client: "A browser app cannot import {{specifier}}: it runs on the server.",
      upward:
        "The layers go one way, and this package stands beneath {{specifier}}. What each package may use is in packages/tooling/lint/rules/import-boundaries.mjs.",
      provider:
        "A provider builds on @factorify/provider-core, or on provider-acp, and on nothing else of ours: not {{specifier}}. Only the registry knows every provider.",
      runner: "Only a worker runs agents: {{specifier}} starts programs. Import the providers' names from @factorify/provider-registry/catalog.",
      workflow: "Only packages/sdk builds on {{specifier}}. Write workflows with @factorify/sdk.",
      private: "{{specifier}} is not a public entry of its package.",
      relative: "Import another package through its public entry, not {{specifier}}.",
    },
  },
  create(context) {
    const { root, path, owner } = fileContext(context);
    const worker = path.startsWith("packages/worker/src/");
    // The worker is a package so that anyone can start one, but it stands where an app does.
    const app = worker || /^apps\/[^/]+\/src\//.test(path);
    const provider = /^packages\/providers\/([^/]+)\//.exec(path)?.[1];
    const browser = path.startsWith("apps/workbench/");
    const beneath = path.startsWith("packages/") && !PLACED_ELSEWHERE.test(path) ? (BENEATH.get(workspacePackage(path)) ?? []) : undefined;
    const testFile = TEST_FILE.test(path);
    const domains = domainPackageNames(root);

    /** @param {string} specifier */
    const problem = (specifier) => {
      if (TEST_HELPER.test(specifier)) {
        if (!testFile) return "testing";
        if (specifier.startsWith("@")) return undefined;
      }
      if (specifier.startsWith(".")) {
        const target = relative(root, resolve(root, path, "..", specifier)).split(sep).join("/");
        const inDomain = /^packages\/domains\/([^/]+)\//.exec(target)?.[1];
        if (app && inDomain) return "domain";
        if (inDomain && inDomain !== owner) return "relative";
        if (owner && !inDomain) return "relative";
        return undefined;
      }
      if (specifier === "effect/workflow" || specifier.startsWith("effect/workflow/")) return path.startsWith("packages/sdk/") ? undefined : "workflow";
      if (provider !== undefined && OURS.test(specifier)) return isOpenToProvider(provider, path, specifier) ? undefined : "provider";
      const database = specifier === "drizzle-orm" || specifier.startsWith("drizzle-orm/");
      if (browser && database) return "client";
      if (worker && (database || specifier === "node:sqlite" || specifier === "@factorify/application/control-plane")) return "store";
      const [packageName, subpath] = OURS.exec(specifier)?.slice(1) ?? [];
      if (packageName === undefined) return undefined;
      if (beneath && !beneath.includes(packageName)) return "upward";
      if (packageName === "@factorify/worker" && (owner || path.startsWith("packages/application/"))) return "upward";
      if (domains.has(packageName)) {
        if (app) return "domain";
        return subpath === undefined || subpath === "schema" || subpath === "api" ? undefined : "private";
      }
      if (owner && packageName === "@factorify/application") return "upward";
      if (AGENT_RUNNERS.has(specifier)) return worker ? undefined : "runner";
      if (!PUBLIC_ENTRIES.has(specifier)) return "private";
      return browser && !BROWSER_ENTRIES.has(specifier) ? "client" : undefined;
    };

    return importVisitors((specifier, node) => {
      const messageId = problem(specifier);
      if (messageId) context.report({ node, messageId, data: { specifier } });
    });
  },
};
export default rule;
