import type { MigrationInterface, QueryRunner } from "typeorm";

export class M0275DevMmClarifications1700000000275 implements MigrationInterface {
  readonly name = "M0275DevMmClarifications1700000000275";

  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM platform_schema_versions WHERE namespace='core' AND version=270) THEN
          RAISE EXCEPTION 'DEV_MM_CLARIFICATION_SCHEMA_VERSION_MISMATCH';
        END IF;
      END $$;
      CREATE TABLE dev_mm_clarifications (
        id uuid PRIMARY KEY,
        workspace_id uuid NOT NULL,
        project_id uuid NOT NULL,
        principal_id uuid NOT NULL REFERENCES identities(id),
        author_mm_user_id text NOT NULL CHECK (author_mm_user_id ~ '^[a-z0-9]{26}$'),
        source_post_id text NOT NULL CHECK (source_post_id ~ '^[a-z0-9]{26}$'),
        dm_channel_id text NULL CHECK (dm_channel_id ~ '^[a-z0-9]{26}$'),
        prompt_post_id text NULL CHECK (prompt_post_id ~ '^[a-z0-9]{26}$'),
        reply_post_id text NULL CHECK (reply_post_id ~ '^[a-z0-9]{26}$'),
        selected_binding_id uuid NULL,
        response_state text NOT NULL DEFAULT 'NOT_STARTED' CHECK (response_state IN ('NOT_STARTED','IN_FLIGHT','SENT','UNKNOWN')),
        request_kind text NOT NULL CHECK (request_kind IN ('ASSIGNED_LIST','ASSIGNED_COUNT')),
        candidate_binding_ids uuid[] NOT NULL CHECK (cardinality(candidate_binding_ids) BETWEEN 2 AND 10 AND array_position(candidate_binding_ids, NULL) IS NULL),
        state text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING','PROCESSING','RESOLVED','EXPIRED','CANCELLED')),
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        expires_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        checked_at timestamptz NULL,
        CHECK ((dm_channel_id IS NULL) = (prompt_post_id IS NULL)),
        CHECK ((reply_post_id IS NULL) = (selected_binding_id IS NULL)),
        CHECK (selected_binding_id IS NULL OR selected_binding_id=ANY(candidate_binding_ids)),
        CHECK (state <> 'PROCESSING' OR (reply_post_id IS NOT NULL AND selected_binding_id IS NOT NULL AND prompt_post_id IS NOT NULL)),
        CHECK (response_state = 'NOT_STARTED' OR state IN ('PROCESSING','RESOLVED')),
        CHECK (expires_at > created_at AND expires_at <= created_at + interval '10 minutes'),
        FOREIGN KEY (workspace_id,project_id) REFERENCES projects(workspace_id,id)
      );
      CREATE UNIQUE INDEX dev_mm_clarification_pending_uq
        ON dev_mm_clarifications(workspace_id,project_id,author_mm_user_id) WHERE state IN ('PENDING','PROCESSING');
      CREATE INDEX dev_mm_clarification_expiry_idx
        ON dev_mm_clarifications(expires_at) WHERE state='PENDING';
      UPDATE platform_schema_versions SET version=275,applied_at=clock_timestamp() WHERE namespace='core' AND version=270;
    `);
  }

  async down(runner: QueryRunner): Promise<void> {
    if (!runner.isTransactionActive)
      throw new Error("DEV_MM_CLARIFICATION_ROLLBACK_TRANSACTION_REQUIRED");
    await runner.query("LOCK TABLE dev_mm_clarifications IN ACCESS EXCLUSIVE MODE");
    const rows = (await runner.query(
      "SELECT EXISTS(SELECT 1 FROM dev_mm_clarifications) AS present",
    )) as { present: boolean }[];
    if (rows[0]?.present)
      throw new Error("DEV_MM_CLARIFICATION_ROLLBACK_REQUIRES_EXPLICIT_HANDLING");
    await runner.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM platform_schema_versions WHERE namespace='core' AND version=275) THEN
          RAISE EXCEPTION 'DEV_MM_CLARIFICATION_SCHEMA_VERSION_MISMATCH';
        END IF;
      END $$;
      DROP TABLE dev_mm_clarifications;
      UPDATE platform_schema_versions SET version=270,applied_at=clock_timestamp() WHERE namespace='core' AND version=275;
    `);
  }
}
