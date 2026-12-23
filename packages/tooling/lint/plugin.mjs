// @ts-check
import datatableUrlState from "./rules/datatable-url-state.mjs";
import domainLayout from "./rules/domain-layout.mjs";
import domainSchema from "./rules/domain-schema.mjs";
import effectCore from "./rules/effect-core.mjs";
import effectPlatformIo from "./rules/effect-platform-io.mjs";
import effectUi from "./rules/effect-ui.mjs";
import featureBoundaries from "./rules/feature-boundaries.mjs";
import importBoundaries from "./rules/import-boundaries.mjs";
import maxFileLines from "./rules/max-file-lines.mjs";
import noGenericServices from "./rules/no-generic-services.mjs";
import noHiddenAny from "./rules/no-hidden-any.mjs";
import noInventedTypes from "./rules/no-invented-types.mjs";
import noJsdocCasts from "./rules/no-jsdoc-casts.mjs";
import noOverloads from "./rules/no-overloads.mjs";
import noRawDbOutsideDomains from "./rules/no-raw-db-outside-domains.mjs";
import noRawSql from "./rules/no-raw-sql.mjs";
import noSkippedTests from "./rules/no-skipped-tests.mjs";
import noTypePredicate from "./rules/no-type-predicate.mjs";
import validatedInput from "./rules/validated-input.mjs";
import workspaceEscape from "./rules/workspace-escape.mjs";

export default {
  meta: { name: "factorify" },
  rules: {
    "datatable-url-state": datatableUrlState,
    "domain-layout": domainLayout,
    "domain-schema": domainSchema,
    "effect-core": effectCore,
    "effect-platform-io": effectPlatformIo,
    "effect-ui": effectUi,
    "feature-boundaries": featureBoundaries,
    "import-boundaries": importBoundaries,
    "max-file-lines": maxFileLines,
    "no-generic-services": noGenericServices,
    "no-hidden-any": noHiddenAny,
    "no-invented-types": noInventedTypes,
    "no-jsdoc-casts": noJsdocCasts,
    "no-overloads": noOverloads,
    "no-raw-db-outside-domains": noRawDbOutsideDomains,
    "no-raw-sql": noRawSql,
    "no-skipped-tests": noSkippedTests,
    "no-type-predicate": noTypePredicate,
    "validated-input": validatedInput,
    "workspace-escape": workspaceEscape,
  },
};
