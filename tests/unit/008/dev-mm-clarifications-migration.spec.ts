import { expect, it, vi } from "vitest";

import { M0275DevMmClarifications1700000000275 } from "../../../packages/platform-persistence-typeorm/src/migrations/core/0275-dev-mm-clarifications.ts";
import { M0280DevMmAssigneeOptions1700000000280 } from "../../../packages/platform-persistence-typeorm/src/migrations/core/0280-dev-mm-assignee-options.ts";
import { M0285DevMmDialogueChoice1700000000285 } from "../../../packages/platform-persistence-typeorm/src/migrations/core/0285-dev-mm-dialogue-choice.ts";
import { M0290DevMmAgentEvidence1700000000290 } from "../../../packages/platform-persistence-typeorm/src/migrations/core/0290-dev-mm-agent-evidence.ts";
import { coreMigrationRegistry } from "../../../packages/platform-persistence-typeorm/src/migrations/core/index.ts";

it("registers the bounded clarification store and protects rollback", async () => {
  expect(coreMigrationRegistry.at(-5)).toMatchObject({ order: 275 });
  const migration = new M0275DevMmClarifications1700000000275();
  const query = vi.fn().mockResolvedValue(undefined);
  await migration.up({ query } as never);
  expect(String(query.mock.calls[0]![0])).toContain("CREATE TABLE dev_mm_clarifications");
  expect(String(query.mock.calls[0]![0])).toContain("interval '10 minutes'");
  await expect(migration.down({ query, isTransactionActive: false } as never)).rejects.toThrow(
    "DEV_MM_CLARIFICATION_ROLLBACK_TRANSACTION_REQUIRED",
  );
  query.mockResolvedValueOnce(undefined).mockResolvedValueOnce([{ present: true }]);
  await expect(migration.down({ query, isTransactionActive: true } as never)).rejects.toThrow(
    "DEV_MM_CLARIFICATION_ROLLBACK_REQUIRES_EXPLICIT_HANDLING",
  );
});

it("adds assignee snapshots, expires old prompts and protects rollback", async () => {
  expect(coreMigrationRegistry.at(-4)).toMatchObject({ order: 280 });
  const migration = new M0280DevMmAssigneeOptions1700000000280();
  const query = vi.fn().mockResolvedValue(undefined);
  await migration.up({ query } as never);
  expect(String(query.mock.calls[0]![0])).toContain("ADD COLUMN candidate_snapshots jsonb");
  expect(String(query.mock.calls[0]![0])).toContain("state='CANCELLED'");
  expect(String(query.mock.calls[0]![0])).toContain("response_state='UNKNOWN'");
  await expect(migration.down({ query, isTransactionActive: false } as never)).rejects.toThrow(
    "DEV_MM_ASSIGNEE_OPTIONS_ROLLBACK_TRANSACTION_REQUIRED",
  );
  query.mockResolvedValueOnce(undefined).mockResolvedValueOnce([{ present: true }]);
  await expect(migration.down({ query, isTransactionActive: true } as never)).rejects.toThrow(
    "DEV_MM_ASSIGNEE_OPTIONS_ROLLBACK_REQUIRES_EXPLICIT_HANDLING",
  );
});

it("registers dialogue choices without message contents and protects rollback", async () => {
  expect(coreMigrationRegistry.at(-3)).toMatchObject({ order: 285 });
  const migration = new M0285DevMmDialogueChoice1700000000285();
  const query = vi.fn().mockResolvedValue(undefined);
  await migration.up({ query } as never);
  expect(String(query.mock.calls[0]![0])).toContain("CREATE TABLE dev_mm_dialogue_choices");
  expect(String(query.mock.calls[0]![0])).toContain("CREATE TABLE dev_mm_direct_channels");
  expect(String(query.mock.calls[0]![0])).toContain("CREATE TABLE dev_mm_direct_inbox");
  expect(String(query.mock.calls[0]![0])).toContain("CREATE TABLE dev_mm_direct_origins");
  expect(String(query.mock.calls[0]![0])).toContain("processing_fence");
  expect(String(query.mock.calls[0]![0])).not.toContain("message text");
  await expect(migration.down({ query, isTransactionActive: false } as never)).rejects.toThrow("DEV_MM_DIALOGUE_ROLLBACK_TRANSACTION_REQUIRED");
  query.mockResolvedValueOnce(undefined).mockResolvedValueOnce([{ present: true }]);
  await expect(migration.down({ query, isTransactionActive: true } as never)).rejects.toThrow("DEV_MM_DIALOGUE_ROLLBACK_REQUIRES_EXPLICIT_HANDLING");
});

it("registers bounded agent evidence and protects rollback", async () => {
  expect(coreMigrationRegistry.at(-2)).toMatchObject({ order: 290 });
  const migration = new M0290DevMmAgentEvidence1700000000290();
  const query = vi.fn().mockResolvedValue(undefined);
  await migration.up({ query } as never);
  expect(String(query.mock.calls[0]![0])).toContain("REFERENCES dev_mm_direct_origins");
  expect(String(query.mock.calls[0]![0])).toContain("jsonb_array_length(reads)<=64");
  await expect(migration.down({ query, isTransactionActive: false } as never)).rejects.toThrow("ROLLBACK_TRANSACTION_REQUIRED");
  query.mockResolvedValueOnce(undefined).mockResolvedValueOnce([{ present: true }]);
  await expect(migration.down({ query, isTransactionActive: true } as never)).rejects.toThrow("ROLLBACK_REQUIRES_EXPLICIT_HANDLING");
});
