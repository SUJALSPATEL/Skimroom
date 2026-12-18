/**
 * STDIO serving for the native Skimroom MCP server.
 *
 * The official SDK's `serveStdio` owns protocol-era negotiation, transport
 * lifecycle, and serialized writes. This wrapper injects the existing
 * Skimroom content store and exposes a `closed` promise so callers (including
 * the CLI) can release resources and exit cleanly on client disconnect.
 */
import type { Readable, Writable } from "node:stream";

import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";

import { createSkimroomMcpServer, type SkimroomMcpServerOptions } from "./server.js";
import { resolveRetrievalLimits } from "./retrieval.js";

/** Options for serving Skimroom MCP over STDIO in the current process. */
export interface SkimroomMcpStdioOptions extends SkimroomMcpServerOptions {
  /** Input stream carrying JSON-RPC messages. Defaults to process.stdin. */
  readonly input?: Readable;
  /** Output stream receiving JSON-RPC messages. Defaults to process.stdout. */
  readonly output?: Writable;
  /**
   * Called for out-of-band transport or server errors. The SDK never writes
   * these errors onto the protocol stream. Do not log protocol payloads here.
   */
  readonly onError?: (error: Error) => void;
  /** Maximum inbound message buffer in bytes. Defaults to the SDK's 10 MB. */
  readonly maxBufferSize?: number;
}

/** Handle for a running STDIO MCP server. */
export interface SkimroomMcpStdioHandle {
  /** Resolves when the connection closes, via EOF, transport close, or `close()`. */
  readonly closed: Promise<void>;
  /** Tears the connection down and closes the transport. */
  close(): Promise<void>;
}

/**
 * Serves the Skimroom MCP server over STDIO using the supplied content store.
 *
 * The store is not constructed or initialized here: callers provide the
 * existing Skimroom `ContentStore` and remain responsible for its lifecycle.
 * STDOUT is used only by the MCP protocol transport.
 */
export function serveSkimroomMcpStdio(
  options: SkimroomMcpStdioOptions,
): SkimroomMcpStdioHandle {
  const limits = resolveRetrievalLimits(options.retrievalLimits);
  const serverOptions: SkimroomMcpServerOptions = {
    store: options.store,
    retrievalLimits: limits,
  };
  const transport = new StdioServerTransport(
    options.input ?? process.stdin,
    options.output ?? process.stdout,
    options.maxBufferSize === undefined
      ? undefined
      : { maxBufferSize: options.maxBufferSize },
  );

  let resolveClosed: () => void = () => undefined;
  const closed = new Promise<void>((resolvePromise) => {
    resolveClosed = resolvePromise;
  });
  let markedClosed = false;
  const markClosed = (): void => {
    if (markedClosed) {
      return;
    }
    markedClosed = true;
    resolveClosed();
  };

  // The SDK invokes transport.close() itself on stdin EOF and transport
  // errors, and its handle closes the transport too. Observing that call lets
  // callers await disconnect without polling or touching process globals.
  const originalClose = transport.close.bind(transport);
  transport.close = async (): Promise<void> => {
    markClosed();
    await originalClose();
  };

  const sdkHandle = serveStdio(() => createSkimroomMcpServer(serverOptions), {
    transport,
    ...(options.onError === undefined ? {} : { onerror: options.onError }),
  });

  return {
    closed,
    close: async (): Promise<void> => {
      markClosed();
      await sdkHandle.close();
    },
  };
}
