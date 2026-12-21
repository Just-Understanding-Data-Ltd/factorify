import {defineConfig} from "vitest/config";
export default defineConfig({test:{include:["apps/native/src/**/*.observability.test.ts"],testTimeout:60000,hookTimeout:60000,fileParallelism:false}});
