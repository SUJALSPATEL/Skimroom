/**
 * Import-probe helper: records resolved module specifiers while importing
 * Skimroom's root entry, its CLI, and invoking MCP help dynamically. Used to
 * verify the MCP SDK is never loaded by ordinary optimization or CLI usage.
 */
import { registerHooks } from "node:module";

const seen: string[] = [];
registerHooks({
  resolve(specifier, context, nextResolve) {
    seen.push(specifier);
    return nextResolve(specifier, context);
  },
});

function mcpSpecifiers(): string[] {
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
