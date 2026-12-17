/**
 * Integration test worker: a separate Node.js process that runs one storage
 * scenario against a shared directory and prints a JSON result to stdout.
 *
 * Run through `test/restart-worker.test.ts`:
 *   tsx test/helpers/restart-worker.ts <scenario> <directory> [payload...]
 */
import { createSkimroom } from "../../src/skimroom.js";
import { ContentStoreError } from "../../src/storage/content-store.js";
import { DurableContentStore } from "../../src/storage/durable-content-store.js";

function emit(value: unknown): void {
  process.stdout.write(JSON.stringify(value));
}

function errorInfo(error: unknown): { name: string; code?: string; message: string } {
  if (error instanceof ContentStoreError) {
    return { name: error.name, code: error.code, message: error.message };
  }
  if (error instanceof Error) {
    return { name: error.name, message: error.message };
  }
  return { name: "Unknown", message: String(error) };
}

function logFixture(): string {
  const lines: string[] = [];
  for (let i = 0; i < 200; i += 1) {
    lines.push(
      `2026-01-01T00:00:${String(i % 60).padStart(2, "0")}Z worker polled queue depth=0`,
    );
  }
  lines.push("2026-01-01T00:01:00Z ERROR payment gateway timeout");
  return lines.join("\n");
}

async function main(): Promise<void> {
  const [scenario, directory] = process.argv.slice(2);
  if (scenario === undefined || directory === undefined) {
    throw new Error("usage: restart-worker.ts <scenario> <directory>");
  }
  switch (scenario) {
    case "store": {
      const content = process.argv[4] ?? "";
      const store = new DurableContentStore({ directory });
      const retained = await store.put(content);
      const stored = await store.get(retained.reference);
      emit({
        reference: retained.reference,
        bytes: retained.bytes,
        deduplicated: retained.deduplicated,
        content: stored.content,
      });
      break;
    }
    case "retrieve": {
      const reference = process.argv[4] ?? "";
      const store = new DurableContentStore({ directory });
      try {
        const stored = await store.get(reference as never);
        emit({ ok: true, content: stored.content });
      } catch (error) {
        emit({ ok: false, error: errorInfo(error) });
      }
      break;
    }
    case "optimize": {
      const skim = createSkimroom({
        storage: new DurableContentStore({ directory }),
      });
      const content = logFixture();
      const result = await skim.optimize({ content, contentType: "log" });
      emit({
        reference: result.originalReference,
        originalRetained: result.originalRetained,
        optimizedContent: result.optimizedContent,
        bytesSaved: result.statistics.bytesSaved,
      });
      break;
    }
    case "retrieve-sdk": {
      const reference = process.argv[4] ?? "";
      const skim = createSkimroom({
        storage: new DurableContentStore({ directory }),
      });
      try {
        const original = await skim.retrieveOriginal(reference);
        emit({ ok: true, content: original.content });
      } catch (error) {
        emit({ ok: false, error: errorInfo(error) });
      }
      break;
    }
    default:
      throw new Error(`unknown scenario: ${scenario}`);
  }
}

main().catch((error: unknown) => {
  emit({ fatal: errorInfo(error) });
  process.exitCode = 1;
});
