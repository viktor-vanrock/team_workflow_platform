import { DataSource } from "typeorm";
import { describe, expect, it } from "vitest";

import { M0290DevMmAgentEvidence1700000000290 } from "../../../packages/platform-persistence-typeorm/src/migrations/core/0290-dev-mm-agent-evidence.ts";
import { startPostgres } from "../../../packages/platform-testkit/src/postgres.ts";
import { POSTGRES_TEST_IMAGES } from "../../testcontainers.config.ts";

describe.runIf(process.env.AWP_RUN_CONTAINER_TESTS === "true")("agent evidence migration", () => {
  it.each(POSTGRES_TEST_IMAGES)("binds evidence to its origin and protects rollback on %s", async (image) => {
    const postgres = await startPostgres(image);
    const source = new DataSource({ type: "postgres", url: postgres.url });
    try {
      await source.initialize();
      await source.query(`
        CREATE TABLE platform_schema_versions(namespace text PRIMARY KEY,version integer,applied_at timestamptz);
        INSERT INTO platform_schema_versions VALUES('core',285,clock_timestamp());
        CREATE TABLE dev_mm_direct_origins(workspace_id uuid NOT NULL,project_id uuid NOT NULL,
          channel_id text NOT NULL,bot_post_id text NOT NULL,
          PRIMARY KEY(workspace_id,project_id,channel_id,bot_post_id));
      `);
      const migration = new M0290DevMmAgentEvidence1700000000290();
      const runner = source.createQueryRunner();
      await migration.up(runner);
      expect(await source.query("SELECT version FROM platform_schema_versions WHERE namespace='core'"))
        .toEqual([{ version: 290 }]);
      const workspace = "11111111-1111-4111-8111-111111111111";
      const project = "22222222-2222-4222-8222-222222222222";
      const values = [workspace, project, "channel", "post", "a".repeat(64), "[]"];
      await expect(source.query("INSERT INTO dev_mm_agent_evidence(workspace_id,project_id,channel_id,bot_post_id,answer_digest,reads) VALUES($1,$2,$3,$4,$5,$6::jsonb)", values)).rejects.toThrow();
      await source.query("INSERT INTO dev_mm_direct_origins VALUES($1,$2,$3,$4)", values.slice(0, 4));
      await source.query("INSERT INTO dev_mm_agent_evidence(workspace_id,project_id,channel_id,bot_post_id,answer_digest,reads) VALUES($1,$2,$3,$4,$5,$6::jsonb)", values);
      await runner.startTransaction();
      await expect(migration.down(runner)).rejects.toThrow("DEV_MM_AGENT_EVIDENCE_ROLLBACK_REQUIRES_EXPLICIT_HANDLING");
      await runner.rollbackTransaction();
      await source.query("DELETE FROM dev_mm_direct_origins WHERE workspace_id=$1 AND project_id=$2", [workspace, project]);
      expect(await source.query("SELECT count(*)::int AS count FROM dev_mm_agent_evidence")).toEqual([{ count: 0 }]);
      await runner.startTransaction();
      await migration.down(runner);
      await runner.commitTransaction();
      expect(await source.query("SELECT version FROM platform_schema_versions WHERE namespace='core'"))
        .toEqual([{ version: 285 }]);
      await runner.release();
    } finally {
      await source.destroy();
      await postgres.stop();
    }
  });
});
