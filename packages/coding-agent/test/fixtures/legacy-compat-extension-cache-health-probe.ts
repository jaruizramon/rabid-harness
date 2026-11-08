import { __isExtensionParseCacheAvailableForTests } from "../../src/extensibility/plugins/legacy-compat";

process.stdout.write(__isExtensionParseCacheAvailableForTests() ? "AVAILABLE\n" : "UNAVAILABLE\n");
