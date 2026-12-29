/**
 * Import-probe helper: records resolved module specifiers while importing
 * Skimroom's root entry, its CLI, and invoking MCP help dynamically. Used to
 * verify the MCP SDK is never loaded by ordinary optimization or CLI usage.
 */
import * as nodeModule from "node:module";
import { MessageChannel, receiveMessageOnPort } from "node:worker_threads";

const seen: string[] = [];
const { port1, port2 } = new MessageChannel();
// Missing in early releases of Node 22, whatever the type says.
if (typeof (nodeModule as { registerHooks?: unknown }).registerHooks === "function") {
  nodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      seen.push(specifier);
      return nextResolve(specifier, context);
    },
  });
} else {
  const hooks = `
    let port;
    export const initialize = (data) => { port = data; };
    export const resolve = (specifier, context, next) => {
      port.postMessage(specifier);
      return next(specifier, context);
    };`;
  nodeModule.register(`data:text/javascript,${encodeURIComponent(hooks)}`, {
    data: port2,
    transferList: [port2],
  });
}

function mcpSpecifiers(): string[] {
  for (
    let received = receiveMessageOnPort(port1) as { message: string } | undefined;
    received !== undefined;
    received = receiveMessageOnPort(port1) as { message: string } | undefined
  ) {
    seen.push(received.message);
  }
  return seen.filter((specifier) => specifier.startsWith("@modelcontextprotocol/"));
}

await import("../../src/index.js");
const afterRootImport = mcpSpecifiers();

const cli = await import("../../src/cli.js");
let output = "";
const io = {
  write: (message: string) => {
    output += message;
  },
  writeError: () => undefined,
};
const rootHelp = cli.run(["--help"], io);
await Promise.resolve(rootHelp);
const afterRootHelp = mcpSpecifiers();

const mcpHelp = cli.run(["mcp", "--help"], io);
await Promise.resolve(mcpHelp);
const afterMcpHelp = mcpSpecifiers();

process.stdout.write(
  JSON.stringify({
    afterRootImport: afterRootImport.length,
    afterRootHelp: afterRootHelp.length,
    afterMcpHelp: afterMcpHelp.length,
    advertisedMcp: output.includes("mcp serve"),
    commandAdvertised: output.includes("mcp serve"),
  }),
);
port1.close();
