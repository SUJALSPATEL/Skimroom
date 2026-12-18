/**
 * Integration test helper: serves Skimroom MCP over STDIO using the
 * programmatic `skimroom/mcp` API and an existing durable store directory.
 */
import { serveSkimroomMcpStdio } from "../../src/mcp/index.js";
import { DurableContentStore } from "../../src/storage/durable-content-store.js";

async function main(): Promise<void> {
  const directory = process.argv[2];
  if (directory === undefined) {
    process.stderr.write("mcp-stdio-server: storage directory argument is required\n");
    process.exitCode = 1;
    return;
  }
  const store = new DurableContentStore({ directory });
  await store.initialize();
  const handle = serveSkimroomMcpStdio({
    store,
    onError: () => {
      process.stderr.write("mcp-stdio-server: transport error\n");
    },
  });
  await handle.closed;
}

main().catch((error: unknown) => {
  const name = error instanceof Error ? error.name : "UnknownError";
  process.stderr.write(`mcp-stdio-server: startup failed (${name})\n`);
  process.exitCode = 1;
});
