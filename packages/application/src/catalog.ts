/**
 * The control-plane catalog, its typed HTTP client and the MCP tools derived from it. Browser-safe: it imports `effect` and
 * schemas only, never the SQLite store, the repositories or Node.
 */
export * from "./contracts";
export * from "./client";
export * from "./platform/contract";
export * from "./mcp";
