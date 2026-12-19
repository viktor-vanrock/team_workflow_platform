import type { MigrationInterface, QueryRunner } from "typeorm";

export class M0260DevMmPoll1700000000260 implements MigrationInterface {
  readonly name = "M0260DevMmPoll1700000000260";

  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      CREATE TABLE dev_mm_poll_cursors (
        workspace_id uuid NOT NULL,
        project_id uuid NOT NULL,
        channel_id text NOT NULL,
        anchor_post_id text NULL,
        initialized boolean NOT NULL DEFAULT false,
        polling_state text NOT NULL DEFAULT 'ACTIVE' CHECK (polling_state IN ('ACTIVE','STOPPED_ANCHOR_MISSING')),
        lease_owner uuid NULL,
        lease_until timestamptz NULL,
        fence bigint NOT NULL DEFAULT 0 CHECK (fence >= 0),
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (workspace_id,project_id,channel_id),
        FOREIGN KEY (workspace_id,project_id) REFERENCES projects(workspace_id,id),
        CHECK ((lease_owner IS NULL) = (lease_until IS NULL))
      );
      CREATE TABLE dev_mm_poll_inbox (
        workspace_id uuid NOT NULL,
        project_id uuid NOT NULL,
        channel_id text NOT NULL,
        post_id text NOT NULL,
        author_mm_user_id text NOT NULL,
        processing_state text NOT NULL DEFAULT 'PENDING' CHECK (processing_state IN ('PENDING','PROCESSING','FINISHED','INPUT_UNAVAILABLE')),
        processing_fence bigint NULL CHECK (processing_fence IS NULL OR processing_fence > 0),
        dm_state text NOT NULL DEFAULT 'NOT_STARTED' CHECK (dm_state IN ('NOT_STARTED','IN_FLIGHT','SENT','UNKNOWN','SKIPPED')),
        dm_attempted_at timestamptz NULL,
        thread_state text NOT NULL DEFAULT 'NOT_STARTED' CHECK (thread_state IN ('NOT_STARTED','IN_FLIGHT','SENT','UNKNOWN','SKIPPED')),
        result_code text NULL,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (workspace_id,project_id,channel_id,post_id),
        FOREIGN KEY (workspace_id,project_id,channel_id) REFERENCES dev_mm_poll_cursors(workspace_id,project_id,channel_id),
        CHECK ((processing_state = 'PROCESSING') = (processing_fence IS NOT NULL)),
        CHECK ((dm_state IN ('IN_FLIGHT','SENT','UNKNOWN')) = (dm_attempted_at IS NOT NULL))
      );
      CREATE INDEX dev_mm_poll_inbox_processing_idx ON dev_mm_poll_inbox(workspace_id,project_id,channel_id,created_at)
        WHERE processing_state IN ('PENDING','PROCESSING');
      UPDATE platform_schema_versions SET version=260,applied_at=clock_timestamp() WHERE namespace='core';
    `);
  }

  async down(runner: QueryRunner): Promise<void> {
    if (!runner.isTransactionActive) throw new Error("DEV_MM_POLL_ROLLBACK_TRANSACTION_REQUIRED");
    await runner.query("LOCK TABLE dev_mm_poll_cursors,dev_mm_poll_inbox IN ACCESS EXCLUSIVE MODE");
    const rows = (await runner.query(
      "SELECT EXISTS(SELECT 1 FROM dev_mm_poll_cursors) OR EXISTS(SELECT 1 FROM dev_mm_poll_inbox) AS present",
    )) as { present: boolean }[];
    if (rows[0]?.present) throw new Error("DEV_MM_POLL_ROLLBACK_REQUIRES_EXPLICIT_HANDLING");
    await runner.query(`
      DROP TABLE dev_mm_poll_inbox;
      DROP TABLE dev_mm_poll_cursors;
      UPDATE platform_schema_versions SET version=255,applied_at=clock_timestamp() WHERE namespace='core';
    `);
  }
}
