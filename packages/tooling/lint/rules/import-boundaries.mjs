// @ts-check
import { relative, resolve, sep } from "node:path";
import { domainPackageNames, fileContext, staticString } from "../context.mjs";

/** What each package besides the domains lets others import. A domain offers its root, /schema and /api. */
const PUBLIC_ENTRIES = new Set([
  "@tx-agent-kit/runtime",
  "@tx-agent-kit/config",
  "@tx-agent-kit/testing",
  // Writing typed workflows, and the engine that runs them. It depends on Effect alone.
  "@tx-agent-kit/sdk",
  "@tx-agent-kit/sdk/engine",
  // What a worker and the control plane say to each other: schemas only.
  "@tx-agent-kit/sdk/protocol",
  // How agents are set and what an arm makes of that. Plain data and pure rules.
  "@tx-agent-kit/sdk/settings",
  // What a factory may opt in to, as `defineFactory` takes it and the control plane reads it. Schemas only.
  "@tx-agent-kit/sdk/factory-settings",
  // The built-in workflow that proposes better instructions, for the control plane that asks and the worker that does it.
  "@tx-agent-kit/optimizer",
  // Models that make images, video and audio, and the machine side of asking them.
  "@tx-agent-kit/media-core",
  "@tx-agent-kit/media-core/node",
  "@tx-agent-kit/media-elevenlabs",
  // The control plane's application layer: its store and every use case. Server only.
  "@tx-agent-kit/application/control-plane",
  // What the studio worker needs to execute claimed runs, without the store.
  "@tx-agent-kit/application/control-plane/worker",
  // The worker, which apps start. It reaches the control plane over HTTP only.
  "@tx-agent-kit/worker",
  // Safe in a browser: the wire schemas, and the use-case catalog with its typed client and MCP tools.
  "@tx-agent-kit/application/control-plane/schemas",
  "@tx-agent-kit/application/control-plane/catalog",
  // What every agent provider is, and the names of the built-in ones. Neither starts anything.
  "@tx-agent-kit/provider-core",
  "@tx-agent-kit/provider-core/model",
  "@tx-agent-kit/provider-registry/catalog",
]);
/** What runs agents on this machine. Only a worker does. */
const AGENT_RUNNERS = new Set(["@tx-agent-kit/provider-registry", "@tx-agent-kit/provider-core/node"]);
const BROWSER_ENTRIES = new Set([
  "@tx-agent-kit/provider-core/model",
  "@tx-agent-kit/sdk/protocol",
  "@tx-agent-kit/sdk/settings",
  // What a factory may opt in to, as `defineFactory` takes it and the control plane reads it. Schemas only.
  "@tx-agent-kit/sdk/factory-settings",
  "@tx-agent-kit/application/control-plane/schemas",
  "@tx-agent-kit/application/control-plane/catalog",
  "@tx-agent-kit/provider-registry/catalog",
]);
const TEST_FILE = /\.test\.[cm]?tsx?$|\/testing\.ts$/;
const TEST_HELPER = /^@tx-agent-kit\/(?:testing|provider-testing|[^/]+\/testing)$|(?:^|\/)testing(?:\.ts)?$/;

/**
 * What a package under packages/providers may import of the rest of the workspace.
 * @param {string} provider its folder
 * @param {string} path
 * @param {string} specifier
 */
const isOpenToProvider = (provider, path, specifier) => {
  const [name, entry] = /^@tx-agent-kit\/provider-([^/]+)(\/.+)?$/.exec(specifier)?.slice(1) ?? [];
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
        "Keep the layers one way (apps, then application, then domains), packages behind their public entries, and server code out of the browser.",
    },
    messages: {
      testing: "Production code cannot import test helpers: {{specifier}}.",
      domain:
        "Apps and the worker reach domains only through @tx-agent-kit/application. Import what {{specifier}} provides from there, adding a use case or re-export if it is missing.",
      store: "A worker has no database: import what it needs from @tx-agent-kit/application/control-plane/worker, not {{specifier}}.",
      client: "A browser app cannot import {{specifier}}: it runs on the server.",
      upward: "A domain cannot import the application layer: {{specifier}}.",
      provider:
        "A provider builds on @tx-agent-kit/provider-core, or on provider-acp, and on nothing else of ours: not {{specifier}}. Only the registry knows every provider.",
      runner: "Only a worker runs agents: {{specifier}} starts programs. Import the providers' names from @tx-agent-kit/provider-registry/catalog.",
      workflow: "Only packages/sdk builds on {{specifier}}. Write workflows with @tx-agent-kit/sdk.",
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
      if (provider !== undefined && specifier.startsWith("@tx-agent-kit/")) return isOpenToProvider(provider, path, specifier) ? undefined : "provider";
      const database = specifier === "drizzle-orm" || specifier.startsWith("drizzle-orm/");
      if (browser && database) return "client";
      if (worker && (database || specifier === "node:sqlite" || specifier === "@tx-agent-kit/application/control-plane")) return "store";
      const [packageName, subpath] = /^(@tx-agent-kit\/[^/]+)(?:\/(.*))?$/.exec(specifier)?.slice(1) ?? [];
      if (packageName === undefined) return undefined;
      if (domains.has(packageName)) {
        if (app) return "domain";
        return subpath === undefined || subpath === "schema" || subpath === "api" ? undefined : "private";
      }
      if (owner && packageName === "@tx-agent-kit/application") return "upward";
      if (AGENT_RUNNERS.has(specifier)) return worker ? undefined : "runner";
      if (!PUBLIC_ENTRIES.has(specifier)) return "private";
      return browser && !BROWSER_ENTRIES.has(specifier) ? "client" : undefined;
    };

    /** @param {import('../types.ts').AstNode | null | undefined} node */
    const check = (node) => {
      const specifier = staticString(node);
      if (specifier === undefined || node == null) return;
      const messageId = problem(specifier);
      if (messageId) context.report({ node, messageId, data: { specifier } });
    };
    return {
      ImportDeclaration: (node) => check(node.source),
      ExportNamedDeclaration: (node) => check(node.source),
      ExportAllDeclaration: (node) => check(node.source),
      ImportExpression: (node) => check(node.source),
      TSImportType: (node) => check(node.source),
      TSExternalModuleReference: (node) => check(node.expression),
      CallExpression(node) {
        if (node.callee.type === "Identifier" && node.callee.name === "require")
          check(node.arguments[0]);
      },
    };
  },
};
export default rule;
