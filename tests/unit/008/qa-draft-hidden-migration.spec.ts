import { expect, it, vi } from "vitest";

import { M0270QaDraftHidden1700000000270 } from "../../../packages/platform-persistence-typeorm/src/migrations/core/0270-qa-draft-hidden.ts";
import { coreMigrationRegistry } from "../../../packages/platform-persistence-typeorm/src/migrations/core/index.ts";

it("adds a separate hiding timestamp and refuses rollback if it contains data", async () => {
  expect(coreMigrationRegistry.find(({ order }) => order === 270)).toBeDefined();
  const migration = new M0270QaDraftHidden1700000000270();
  const query = vi.fn().mockResolvedValue(undefined);
  await migration.up({ query } as never);
  expect(String(query.mock.calls[0]![0])).toContain("ADD COLUMN hidden_at timestamptz NULL");
  await expect(migration.down({ query, isTransactionActive: false } as never)).rejects.toThrow(
    "QA_DRAFT_HIDDEN_ROLLBACK_TRANSACTION_REQUIRED",
  );
  query.mockResolvedValueOnce(undefined).mockResolvedValueOnce([{ present: true }]);
  await expect(migration.down({ query, isTransactionActive: true } as never)).rejects.toThrow(
    "QA_DRAFT_HIDDEN_ROLLBACK_REQUIRES_EXPLICIT_HANDLING",
  );
});
