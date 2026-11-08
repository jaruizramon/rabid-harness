import { isBunTestRuntime } from "@rabid/utils/env";

process.stdout.write(JSON.stringify(isBunTestRuntime()));
