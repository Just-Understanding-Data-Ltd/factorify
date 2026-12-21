import integration from "./vitest.integration.config";
integration.test={...integration.test,include:["apps/api/src/**/*.observability.test.ts","packages/**/*.observability.test.ts"],testTimeout:60000};
export default integration;
