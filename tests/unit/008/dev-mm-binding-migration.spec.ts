import { describe, expect, it, vi } from "vitest";

import { M0265DevMmBindingChallenges1700000000265 } from "../../../packages/platform-persistence-typeorm/src/migrations/core/0265-dev-mm-binding-challenges.ts";
import { coreMigrationRegistry } from "../../../packages/platform-persistence-typeorm/src/migrations/core/index.ts";

describe("dev MM binding challenge migration", () => {
  it("registers the migration and preserves the approved constraints", async () => {
    expect(coreMigrationRegistry.find(({ order }) => order === 265)).toMatchObject({
      order: 265,
      migration: M0265DevMmBindingChallenges1700000000265,
    });
    const query = vi.fn().mockResolvedValue(undefined);
    await new M0265DevMmBindingChallenges1700000000265().up({ query } as never);
    const sql = String(query.mock.calls[0]![0]);
    expect(sql).toContain("version = 260");
    expect(sql).toContain("CREATE TABLE dev_mm_binding_challenges");
    expect(sql).toContain("CREATE UNIQUE INDEX dev_mm_binding_challenge_pending_uq");
    expect(sql).toContain("expires_at <= created_at + interval '10 minutes'");
    expect(sql).toContain("failed_attempts BETWEEN 0 AND 5");
    expect(sql).toContain("SET version = 265");
  });

  it("requires a transaction and refuses destructive rollback in SQL", async () => {
    const migration = new M0265DevMmBindingChallenges1700000000265();
    const query = vi.fn().mockResolvedValue(undefined);
    await expect(migration.down({ query, isTransactionActive: false } as never)).rejects.toThrow(
      "DEV_MM_BIND_ROLLBACK_TRANSACTION_REQUIRED",
    );
    expect(query).not.toHaveBeenCalled();
    await migration.down({ query, isTransactionActive: true } as never);
    const sql = String(query.mock.calls[0]![0]);
    expect(sql).toContain("LOCK TABLE dev_mm_binding_challenges IN ACCESS EXCLUSIVE MODE");
    expect(sql).toContain("DEV_MM_BIND_ROLLBACK_REQUIRES_EXPLICIT_HANDLING");
    expect(sql).toContain("SET version = 260");
  });
});
