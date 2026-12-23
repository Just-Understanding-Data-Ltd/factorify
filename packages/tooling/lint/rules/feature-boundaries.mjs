// @ts-check
import { relative, resolve, sep } from "node:path";
import { fileContext, importVisitors } from "../context.mjs";

const APPLICATION_FEATURE = /^packages\/application\/src\/features\/([^/]+)\//;
const APPLICATION_SHARED = /^packages\/application\/src\/(?:platform|workflows)\//;
/** It names the types of what use cases are given, so it looks at the workflows. */
const PLATFORM = /^packages\/application\/src\/platform\/(?!use-case\.ts$)/;
const ABOVE_PLATFORM = /^packages\/application\/src\/(?!platform\/)/;
const WEB_FEATURE = /^apps\/workbench\/src\/features\/([^/]+)\//;
const WEB_SHARED = /^apps\/workbench\/src\/(?:components|lib)\//;
/** All else is the app: `app`, `main`, and any file beside them. */
const WEB_APP = /^apps\/workbench\/src\/(?!(?:features|components|lib)\/)/;
const WEB_QUERIES = /^apps\/workbench\/src\/features\/[^/]+\/queries(?:\.ts)?\/$/;
/** A test may set up its case through another feature. */
const TEST_FILE = /\.test\.ts$|\/testing(?:\/[^/]+)?\.ts$/;

/** @type {import('../types.ts').Rule} */
const rule = {
  meta: {
    type: "problem",
    schema: [],
    docs: {
      description: "Keep features apart: they share work through workflows, queries and shared components, and never use each other's files.",
    },
    messages: {
      application:
        "Features in packages/application do not import each other ({{specifier}}). What two of them need belongs in platform, and work that spans both in workflows.",
      applicationShared: "platform and workflows do not import a feature ({{specifier}}): features are built on them.",
      platform: "Only platform/use-case.ts looks at what is built on platform, not {{specifier}}. Imports go from features to workflows to platform.",
      web: "A feature of the workbench imports only the queries of another, not {{specifier}}. Shared parts of a page belong in components/shared.",
      webShared: "components and lib do not import a feature ({{specifier}}). Pass what they need as arguments.",
      app: "Features, components and lib do not import the app or test helpers ({{specifier}}). Imports go from app to features to components and lib.",
    },
  },
  create(context) {
    const { root, path } = fileContext(context);
    if (TEST_FILE.test(path)) return {};
    const applicationFeature = APPLICATION_FEATURE.exec(path)?.[1];
    const webFeature = WEB_FEATURE.exec(path)?.[1];

    /** @param {string} specifier */
    const destinationOf = (specifier) => {
      const inWorkbench = specifier.startsWith("@wb/");
      if (!inWorkbench && !specifier.startsWith(".")) return undefined;
      const file = inWorkbench ? resolve(root, "apps/workbench/src", specifier.slice(4)) : resolve(root, path, "..", specifier);
      return relative(root, file).split(sep).join("/");
    };

    /** @param {string} target ends in a slash, so that a feature's folder matches as a file in it does */
    const problemWith = (target) => {
      const feature = APPLICATION_FEATURE.exec(target)?.[1];
      if (applicationFeature) return feature && feature !== applicationFeature ? "application" : undefined;
      if (APPLICATION_SHARED.test(path)) {
        if (feature) return "applicationShared";
        return PLATFORM.test(path) && ABOVE_PLATFORM.test(target) ? "platform" : undefined;
      }
      const other = WEB_FEATURE.exec(target)?.[1];
      const shared = WEB_SHARED.test(path);
      if (webFeature === undefined && !shared) return undefined;
      if (WEB_APP.test(target)) return "app";
      if (shared) return other ? "webShared" : undefined;
      return other && other !== webFeature && !WEB_QUERIES.test(target) ? "web" : undefined;
    };

    return importVisitors((specifier, node) => {
      const destination = destinationOf(specifier);
      const messageId = destination && problemWith(`${destination}/`);
      if (messageId) context.report({ node, messageId, data: { specifier } });
    });
  },
};

export default rule;
