import type { MigrationInterface, QueryRunner } from "typeorm";

export class M0285DevMmDialogueChoice1700000000285 implements MigrationInterface {
  readonly name = "M0285DevMmDialogueChoice1700000000285";

  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM platform_schema_versions WHERE namespace='core' AND version=280) THEN
          RAISE EXCEPTION 'DEV_MM_DIALOGUE_SCHEMA_VERSION_MISMATCH';
        END IF;
      END $$;
      CREATE TABLE dev_mm_dialogue_choices (
        workspace_id uuid NOT NULL,
        project_id uuid NOT NULL,
        author_mm_user_id text NOT NULL CHECK (author_mm_user_id ~ '^[a-z0-9]{26}$'),
        principal_id uuid NOT NULL REFERENCES identities(id),
        source_post_id text NOT NULL CHECK (source_post_id ~ '^[a-z0-9]{26}$'),
        clarification_id uuid NOT NULL REFERENCES dev_mm_clarifications(id) ON DELETE CASCADE,
        binding_id uuid NOT NULL,
        connection_id uuid NOT NULL,
        login_digest text NOT NULL CHECK (login_digest ~ '^sha256:[a-f0-9]{64}$'),
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (workspace_id,project_id,author_mm_user_id,source_post_id),
        FOREIGN KEY (workspace_id,project_id) REFERENCES projects(workspace_id,id)
      );
      CREATE TABLE dev_mm_direct_channels (
        workspace_id uuid NOT NULL,
        project_id uuid NOT NULL,
        channel_id text NOT NULL CHECK (channel_id ~ '^[a-z0-9]{26}$'),
        author_mm_user_id text NOT NULL CHECK (author_mm_user_id ~ '^[a-z0-9]{26}$'),
        principal_id uuid NOT NULL REFERENCES identities(id),
        anchor_post_id text NOT NULL CHECK (anchor_post_id ~ '^[a-z0-9]{26}$'),
        polling_state text NOT NULL DEFAULT 'ACTIVE' CHECK (polling_state IN ('ACTIVE','STOPPED_ANCHOR_MISSING')),
        checked_at timestamptz NULL,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (workspace_id,project_id,channel_id),
        UNIQUE (workspace_id,project_id,author_mm_user_id),
        UNIQUE (workspace_id,project_id,channel_id,author_mm_user_id,principal_id),
        FOREIGN KEY (workspace_id,project_id) REFERENCES projects(workspace_id,id)
      );
      CREATE TABLE dev_mm_direct_inbox (
        workspace_id uuid NOT NULL,
        project_id uuid NOT NULL,
        channel_id text NOT NULL,
        author_mm_user_id text NOT NULL,
        principal_id uuid NOT NULL,
        post_id text NOT NULL CHECK (post_id ~ '^[a-z0-9]{26}$'),
        sequence_id bigint GENERATED ALWAYS AS IDENTITY,
        processing_state text NOT NULL DEFAULT 'PENDING' CHECK (processing_state IN ('PENDING','PROCESSING','FINISHED')),
        processing_fence bigint NULL CHECK (processing_fence > 0),
        ready_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        delivery_state text NOT NULL DEFAULT 'NOT_STARTED' CHECK (delivery_state IN ('NOT_STARTED','IN_FLIGHT','SENT','UNKNOWN','SKIPPED')),
        delivery_attempted_at timestamptz NULL,
        result_code text NULL,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (workspace_id,project_id,channel_id,post_id),
        FOREIGN KEY (workspace_id,project_id,channel_id,author_mm_user_id,principal_id)
          REFERENCES dev_mm_direct_channels(workspace_id,project_id,channel_id,author_mm_user_id,principal_id) ON DELETE CASCADE,
        CHECK ((processing_state='PROCESSING')=(processing_fence IS NOT NULL)),
        CHECK ((processing_state='FINISHED')=(result_code IS NOT NULL)),
        CHECK ((delivery_state IN ('IN_FLIGHT','SENT','UNKNOWN'))=(delivery_attempted_at IS NOT NULL))
      );
      CREATE INDEX dev_mm_direct_inbox_pending_idx ON dev_mm_direct_inbox(workspace_id,project_id,sequence_id)
        WHERE processing_state IN ('PENDING','PROCESSING');
      CREATE TABLE dev_mm_direct_origins (
        workspace_id uuid NOT NULL,
        project_id uuid NOT NULL,
        channel_id text NOT NULL,
        author_mm_user_id text NOT NULL,
        principal_id uuid NOT NULL,
        bot_post_id text NOT NULL CHECK (bot_post_id ~ '^[a-z0-9]{26}$'),
        source_post_id text NOT NULL CHECK (source_post_id ~ '^[a-z0-9]{26}$'),
        source_kind text NOT NULL DEFAULT 'PUBLIC' CHECK (source_kind IN ('PUBLIC','DIRECT')),
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (workspace_id,project_id,channel_id,bot_post_id),
        FOREIGN KEY (workspace_id,project_id,channel_id,author_mm_user_id,principal_id)
          REFERENCES dev_mm_direct_channels(workspace_id,project_id,channel_id,author_mm_user_id,principal_id) ON DELETE CASCADE
      );
      UPDATE platform_schema_versions SET version=285,applied_at=clock_timestamp() WHERE namespace='core' AND version=280;
    `);
  }

  async down(runner: QueryRunner): Promise<void> {
    if (!runner.isTransactionActive) throw new Error("DEV_MM_DIALOGUE_ROLLBACK_TRANSACTION_REQUIRED");
    await runner.query("LOCK TABLE dev_mm_dialogue_choices,dev_mm_direct_channels,dev_mm_direct_inbox,dev_mm_direct_origins IN ACCESS EXCLUSIVE MODE");
    const rows = (await runner.query("SELECT EXISTS(SELECT 1 FROM dev_mm_dialogue_choices) OR EXISTS(SELECT 1 FROM dev_mm_direct_channels) OR EXISTS(SELECT 1 FROM dev_mm_direct_inbox) OR EXISTS(SELECT 1 FROM dev_mm_direct_origins) AS present")) as { present: boolean }[];
    if (rows[0]?.present) throw new Error("DEV_MM_DIALOGUE_ROLLBACK_REQUIRES_EXPLICIT_HANDLING");
    await runner.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM platform_schema_versions WHERE namespace='core' AND version=285) THEN
          RAISE EXCEPTION 'DEV_MM_DIALOGUE_SCHEMA_VERSION_MISMATCH';
        END IF;
      END $$;
      DROP TABLE dev_mm_direct_origins,dev_mm_direct_inbox,dev_mm_direct_channels,dev_mm_dialogue_choices;
      UPDATE platform_schema_versions SET version=280,applied_at=clock_timestamp() WHERE namespace='core' AND version=285;
    `);
  }
}
