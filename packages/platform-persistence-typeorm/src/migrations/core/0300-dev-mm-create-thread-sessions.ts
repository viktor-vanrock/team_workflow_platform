import type { MigrationInterface, QueryRunner } from "typeorm";

export class M0300DevMmCreateThreadSessions1700000000300 implements MigrationInterface {
  readonly name = "M0300DevMmCreateThreadSessions1700000000300";

  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM platform_schema_versions WHERE namespace='core' AND version=295) THEN
          RAISE EXCEPTION 'DEV_MM_CREATE_THREAD_VERSION_CONFLICT';
        END IF;
      END $$;
      CREATE TABLE dev_mm_create_thread_sessions (
        workspace_id uuid NOT NULL,
        project_id uuid NOT NULL,
        channel_id text NOT NULL CHECK (channel_id ~ '^[a-z0-9]{26}$'),
        root_post_id text NOT NULL CHECK (root_post_id ~ '^[a-z0-9]{26}$'),
        author_mm_user_id text NOT NULL CHECK (author_mm_user_id ~ '^[a-z0-9]{26}$'),
        principal_id uuid NOT NULL REFERENCES identities(id),
        source_post_id text NOT NULL CHECK (source_post_id ~ '^[a-z0-9]{26}$'),
        source_message_digest text NOT NULL CHECK (source_message_digest ~ '^[a-f0-9]{64}$'),
        bot_post_id text NOT NULL CHECK (bot_post_id ~ '^[a-z0-9]{26}$'),
        bot_message_digest text NOT NULL CHECK (bot_message_digest ~ '^[a-f0-9]{64}$'),
        expires_at timestamptz NOT NULL,
        PRIMARY KEY (workspace_id,project_id,channel_id,root_post_id,author_mm_user_id),
        FOREIGN KEY (workspace_id,project_id) REFERENCES projects(workspace_id,id)
      );
      CREATE INDEX dev_mm_create_thread_expiry ON dev_mm_create_thread_sessions(expires_at);
      CREATE TABLE dev_mm_create_thread_turns (
        workspace_id uuid NOT NULL,
        project_id uuid NOT NULL,
        channel_id text NOT NULL,
        root_post_id text NOT NULL,
        author_mm_user_id text NOT NULL,
        source_post_id text NOT NULL CHECK (source_post_id ~ '^[a-z0-9]{26}$'),
        source_message_digest text NOT NULL CHECK (source_message_digest ~ '^[a-f0-9]{64}$'),
        bot_post_id text NOT NULL CHECK (bot_post_id ~ '^[a-z0-9]{26}$'),
        bot_message_digest text NOT NULL CHECK (bot_message_digest ~ '^[a-f0-9]{64}$'),
        PRIMARY KEY (workspace_id,project_id,channel_id,root_post_id,author_mm_user_id,source_post_id),
        FOREIGN KEY (workspace_id,project_id,channel_id,root_post_id,author_mm_user_id)
          REFERENCES dev_mm_create_thread_sessions(workspace_id,project_id,channel_id,root_post_id,author_mm_user_id) ON DELETE CASCADE
      );
      UPDATE platform_schema_versions SET version=300,applied_at=clock_timestamp() WHERE namespace='core' AND version=295;
    `);
  }

  async down(runner: QueryRunner): Promise<void> {
    if (!runner.isTransactionActive) throw new Error("DEV_MM_CREATE_THREAD_ROLLBACK_TRANSACTION_REQUIRED");
    await runner.query("LOCK TABLE dev_mm_create_thread_sessions IN ACCESS EXCLUSIVE MODE");
    const rows = await runner.query("SELECT EXISTS(SELECT 1 FROM dev_mm_create_thread_sessions WHERE expires_at>clock_timestamp()) AS present") as { present: boolean }[];
    if (rows[0]?.present) throw new Error("DEV_MM_CREATE_THREAD_ROLLBACK_ACTIVE_SESSIONS");
    await runner.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM platform_schema_versions WHERE namespace='core' AND version=300) THEN
          RAISE EXCEPTION 'DEV_MM_CREATE_THREAD_ROLLBACK_VERSION_CONFLICT';
        END IF;
      END $$;
      DROP TABLE dev_mm_create_thread_turns;
      DROP TABLE dev_mm_create_thread_sessions;
      UPDATE platform_schema_versions SET version=295,applied_at=clock_timestamp() WHERE namespace='core' AND version=300;
    `);
  }
}
