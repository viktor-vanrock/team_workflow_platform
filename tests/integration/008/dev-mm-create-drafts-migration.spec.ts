import { DataSource } from "typeorm";
import { describe, expect, it } from "vitest";

import { M0295DevMmCreateDrafts1700000000295 } from "../../../packages/platform-persistence-typeorm/src/migrations/core/0295-dev-mm-create-drafts.ts";
import { startPostgres } from "../../../packages/platform-testkit/src/postgres.ts";
import { POSTGRES_TEST_IMAGES } from "../../testcontainers.config.ts";

describe.runIf(process.env.AWP_RUN_CONTAINER_TESTS === "true")("Mattermost create drafts migration", () => {
  it.each(POSTGRES_TEST_IMAGES)("preserves data and protects confirmation and rollback on %s", async (image) => {
    const postgres = await startPostgres(image);
    const source = new DataSource({ type: "postgres", url: postgres.url });
    try {
      await source.initialize();
      await source.query(`
        CREATE TABLE platform_schema_versions(namespace text PRIMARY KEY,version integer,applied_at timestamptz);
        INSERT INTO platform_schema_versions VALUES('core',290,clock_timestamp());
        CREATE TABLE identities(id uuid PRIMARY KEY);
        CREATE TABLE projects(workspace_id uuid NOT NULL,id uuid NOT NULL,PRIMARY KEY(workspace_id,id));
      `);
      const workspace = "11111111-1111-4111-8111-111111111111";
      const project = "22222222-2222-4222-8222-222222222222";
      const principal = "33333333-3333-4333-8333-333333333333";
      const draft = "44444444-4444-4444-8444-444444444444";
      const identifier = "a".repeat(26);
      const preview = "b".repeat(26);
      const confirmation = "c".repeat(26);
      await source.query("INSERT INTO identities VALUES($1)", [principal]);
      await source.query("INSERT INTO projects VALUES($1,$2)", [workspace, project]);
      const migration = new M0295DevMmCreateDrafts1700000000295();
      const runner = source.createQueryRunner();
      await migration.up(runner);
      expect(await source.query("SELECT version FROM platform_schema_versions WHERE namespace='core'"))
        .toEqual([{ version: 295 }]);
      expect(await source.query("SELECT id FROM identities")).toEqual([{ id: principal }]);
      await source.query(`INSERT INTO dev_mm_create_drafts(id,workspace_id,project_id,principal_id,author_mm_user_id,
        channel_id,source_post_id,draft,draft_digest,state,expires_at)
        VALUES($1,$2,$3,$4,$5,$5,$5,'{}'::jsonb,$6,'PREPARED',clock_timestamp()+interval '1 hour')`,
      [draft, workspace, project, principal, identifier, "a".repeat(64)]);
      await expect(source.query("UPDATE dev_mm_create_drafts SET state='CONFIRMED' WHERE id=$1", [draft])).rejects.toThrow();
      await source.query(`UPDATE dev_mm_create_drafts SET state='PRESENTED',preview_channel_id=$2,
        preview_post_id=$3,preview_digest=$4 WHERE id=$1`, [draft, identifier, preview, "b".repeat(64)]);
      await expect(source.query("UPDATE dev_mm_create_drafts SET state='DISPATCHING' WHERE id=$1", [draft])).rejects.toThrow();
      await source.query("UPDATE dev_mm_create_drafts SET state='CONFIRMED',confirmation_post_id=$2 WHERE id=$1", [draft, confirmation]);
      await source.query("UPDATE dev_mm_create_drafts SET state='DISPATCHING' WHERE id=$1", [draft]);
      await source.query("UPDATE dev_mm_create_drafts SET state='AMBIGUOUS' WHERE id=$1", [draft]);
      await expect(source.query("UPDATE dev_mm_create_drafts SET state='DISPATCHING' WHERE id=$1", [draft])).rejects.toThrow();
      await expect(source.query("DELETE FROM dev_mm_create_drafts WHERE id=$1", [draft])).rejects.toThrow();
      await expect(source.query("UPDATE dev_mm_create_drafts SET state='CREATED' WHERE id=$1", [draft])).rejects.toThrow();
      await source.query("UPDATE dev_mm_create_drafts SET jira_issue_key='TEST-1' WHERE id=$1", [draft]);
      await expect(source.query("UPDATE dev_mm_create_drafts SET jira_issue_key='TEST-2' WHERE id=$1", [draft])).rejects.toThrow();
      await source.query("UPDATE dev_mm_create_drafts SET state='CREATED' WHERE id=$1", [draft]);
      const rejected = "55555555-5555-4555-8555-555555555555";
      await source.query(`INSERT INTO dev_mm_create_drafts(id,workspace_id,project_id,principal_id,author_mm_user_id,
        channel_id,source_post_id,draft,draft_digest,state,expires_at)
        VALUES($1,$2,$3,$4,$5,$5,$6,'{}'::jsonb,$7,'PREPARED',clock_timestamp()+interval '1 hour')`,
      [rejected, workspace, project, principal, identifier, "d".repeat(26), "a".repeat(64)]);
      await source.query(`UPDATE dev_mm_create_drafts SET state='PRESENTED',preview_channel_id=$2,
        preview_post_id=$3,preview_digest=$4 WHERE id=$1`, [rejected, identifier, preview, "b".repeat(64)]);
      await source.query("UPDATE dev_mm_create_drafts SET state='CONFIRMED',confirmation_post_id=$2 WHERE id=$1",
        [rejected, "e".repeat(26)]);
      await source.query("UPDATE dev_mm_create_drafts SET state='DISPATCHING' WHERE id=$1", [rejected]);
      await source.query("UPDATE dev_mm_create_drafts SET state='NOT_SENT' WHERE id=$1", [rejected]);
      await expect(source.query("UPDATE dev_mm_create_drafts SET state='DISPATCHING' WHERE id=$1", [rejected])).rejects.toThrow();
      await expect(source.query("DELETE FROM dev_mm_create_drafts WHERE id=$1", [rejected])).rejects.toThrow();
      const denied = "66666666-6666-4666-8666-666666666666";
      await source.query(`INSERT INTO dev_mm_create_drafts(id,workspace_id,project_id,principal_id,author_mm_user_id,
        channel_id,source_post_id,draft,draft_digest,state,expires_at)
        VALUES($1,$2,$3,$4,$5,$5,$6,'{}'::jsonb,$7,'PREPARED',clock_timestamp()+interval '1 hour')`,
      [denied, workspace, project, principal, identifier, "f".repeat(26), "a".repeat(64)]);
      await source.query(`UPDATE dev_mm_create_drafts SET state='PRESENTED',preview_channel_id=$2,
        preview_post_id=$3,preview_digest=$4 WHERE id=$1`, [denied, identifier, preview, "b".repeat(64)]);
      await source.query("UPDATE dev_mm_create_drafts SET state='CONFIRMED',confirmation_post_id=$2 WHERE id=$1",
        [denied, "g".repeat(26)]);
      await source.query("UPDATE dev_mm_create_drafts SET state='NOT_SENT' WHERE id=$1", [denied]);
      await expect(source.query("UPDATE dev_mm_create_drafts SET state='DISPATCHING' WHERE id=$1", [denied])).rejects.toThrow();
      await expect(source.query("DELETE FROM dev_mm_create_drafts WHERE id=$1", [denied])).rejects.toThrow();
      await runner.startTransaction();
      await expect(migration.down(runner)).rejects.toThrow("ROLLBACK_REQUIRES_EXPLICIT_HANDLING");
      await runner.rollbackTransaction();
      await source.query("TRUNCATE dev_mm_create_drafts");
      await runner.startTransaction();
      await migration.down(runner);
      await runner.commitTransaction();
      expect(await source.query("SELECT version FROM platform_schema_versions WHERE namespace='core'"))
        .toEqual([{ version: 290 }]);
      await runner.release();
    } finally {
      await source.destroy();
      await postgres.stop();
    }
  });
});
