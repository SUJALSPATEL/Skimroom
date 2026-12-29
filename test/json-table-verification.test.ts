import { expect, it, vi } from "vitest";

import { jsonTableStrategy } from "../src/strategies/json-table.js";

vi.mock("../src/strategies/json-table-decoder.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  representsJson: () => false,
}));

it("neither delivers nor retains anything when a table fails verification", async () => {
  const retain = vi.fn();
  const content = JSON.stringify(
    Array.from({ length: 60 }, (_, id) => ({
      identifier: id,
      description: `text ${String(id)}`,
    })),
  );
  const outcome = await jsonTableStrategy.apply(content, {
    contentType: "json",
    canRetain: true,
    retain,
  });
  expect(outcome).toMatchObject({
    status: "unchanged",
    message: "The tables could not be verified against the input",
  });
  expect(retain).not.toHaveBeenCalled();
});
