/**
 * Public exports for the `skimroom/mcp` subpath.
 *
 * Importing this module loads the MCP SDK and does not happen from the root
 * `skimroom` package entry point. Core optimization, storage, and retrieval
 * users remain unaffected by the MCP dependency.
 */
export {
  DEFAULT_RESPONSE_BYTES,
  MAX_RESPONSE_BYTES,
  MIN_RESPONSE_BYTES,
  OriginalChunkError,
  readOriginalChunk,
  resolveRetrievalLimits,
  type McpRetrievalLimits,
  type OriginalChunk,
  type OriginalChunkErrorCode,
  type OriginalChunkRequest,
  type ResolvedRetrievalLimits,
} from "./retrieval.js";
export {
  createSkimroomMcpServer,
  SKIMROOM_MCP_SERVER_NAME,
  type InspectReferenceToolOutput,
  type RetrieveOriginalToolOutput,
  type SkimroomMcpServerOptions,
  type SkimroomMcpToolErrorCode,
  type StorageStatisticsToolOutput,
} from "./server.js";
export {
  serveSkimroomMcpStdio,
  type SkimroomMcpStdioHandle,
  type SkimroomMcpStdioOptions,
} from "./stdio.js";
export { runMcpCommand, type McpCliIO, type McpCliRuntime } from "./cli.js";
export {
  MCP_SERVE_USAGE,
  MCP_USAGE,
  resolveMcpStorageDirectory,
  SKIMROOM_STORAGE_DIR_ENV,
  type McpStorageDirectoryInput,
  type McpStorageDirectoryResolution,
  type McpStorageDirectorySource,
} from "./config.js";
