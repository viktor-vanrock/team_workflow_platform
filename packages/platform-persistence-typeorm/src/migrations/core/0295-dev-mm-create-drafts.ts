import type { MigrationInterface, QueryRunner } from "typeorm";

export class M0295DevMmCreateDrafts1700000000295 implements MigrationInterface {
  readonly name = "M0295DevMmCreateDrafts1700000000295";

  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM platform_schema_versions WHERE namespace='core' AND version=290) THEN
          RAISE EXCEPTION 'DEV_MM_CREATE_DRAFTS_VERSION_CONFLICT';
        END IF;
      END $$;
      CREATE TABLE dev_mm_create_drafts (
        id uuid PRIMARY KEY,
        workspace_id uuid NOT NULL,
        project_id uuid NOT NULL,
        principal_id uuid NOT NULL REFERENCES identities(id),
        author_mm_user_id text NOT NULL CHECK (author_mm_user_id ~ '^[a-z0-9]{26}$'),
        channel_id text NOT NULL CHECK (channel_id ~ '^[a-z0-9]{26}$'),
        source_post_id text NOT NULL CHECK (source_post_id ~ '^[a-z0-9]{26}$'),
        preview_channel_id text NULL CHECK (preview_channel_id ~ '^[a-z0-9]{26}$'),
        preview_post_id text NULL CHECK (preview_post_id ~ '^[a-z0-9]{26}$'),
        confirmation_post_id text NULL CHECK (confirmation_post_id ~ '^[a-z0-9]{26}$'),
        draft jsonb NOT NULL CHECK (jsonb_typeof(draft)='object' AND octet_length(draft::text)<=65536),
        draft_digest text NOT NULL CHECK (draft_digest ~ '^[a-f0-9]{64}$'),
        preview_digest text NULL CHECK (preview_digest ~ '^[a-f0-9]{64}$'),
        state text NOT NULL CHECK (state IN ('PREPARED','PRESENTED','CONFIRMED','DISPATCHING','NOT_SENT','AMBIGUOUS','CREATED','CANCELLED','EXPIRED')),
        jira_issue_key text NULL CHECK (jira_issue_key ~ '^[A-Z][A-Z0-9_]{0,31}-[1-9][0-9]{0,15}$'),
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        expires_at timestamptz NOT NULL,
        UNIQUE (workspace_id,project_id,author_mm_user_id,source_post_id),
        FOREIGN KEY (workspace_id,project_id) REFERENCES projects(workspace_id,id),
        CHECK (expires_at>created_at),
        CHECK ((preview_channel_id IS NULL AND preview_post_id IS NULL AND preview_digest IS NULL) OR
               (preview_channel_id IS NOT NULL AND preview_post_id IS NOT NULL AND preview_digest IS NOT NULL)),
        CHECK (state NOT IN ('PRESENTED','CONFIRMED','DISPATCHING','NOT_SENT','AMBIGUOUS','CREATED') OR preview_post_id IS NOT NULL),
        CHECK (state NOT IN ('CONFIRMED','DISPATCHING','NOT_SENT','AMBIGUOUS','CREATED') OR confirmation_post_id IS NOT NULL),
        CHECK ((state='CREATED' AND jira_issue_key IS NOT NULL) OR
               (state='AMBIGUOUS') OR (state NOT IN ('CREATED','AMBIGUOUS') AND jira_issue_key IS NULL))
      );
      CREATE UNIQUE INDEX dev_mm_create_one_confirmation ON dev_mm_create_drafts
        (workspace_id,project_id,author_mm_user_id,confirmation_post_id) WHERE confirmation_post_id IS NOT NULL;
      CREATE INDEX dev_mm_create_draft_expiry ON dev_mm_create_drafts (expires_at)
        WHERE state IN ('PREPARED','PRESENTED');
      CREATE FUNCTION dev_mm_create_draft_guard() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP='DELETE' THEN
          IF OLD.state IN ('CONFIRMED','DISPATCHING','NOT_SENT','AMBIGUOUS','CREATED') THEN
            RAISE EXCEPTION 'DEV_MM_CREATE_DRAFT_DELETE_DENIED';
          END IF;
          RETURN OLD;
        END IF;
        IF (NEW.id,NEW.workspace_id,NEW.project_id,NEW.principal_id,NEW.author_mm_user_id,
            NEW.channel_id,NEW.source_post_id,NEW.draft,NEW.draft_digest,NEW.created_at,NEW.expires_at)
           IS DISTINCT FROM
           (OLD.id,OLD.workspace_id,OLD.project_id,OLD.principal_id,OLD.author_mm_user_id,
            OLD.channel_id,OLD.source_post_id,OLD.draft,OLD.draft_digest,OLD.created_at,OLD.expires_at)
           OR (OLD.preview_post_id IS NOT NULL AND
             (NEW.preview_channel_id,NEW.preview_post_id,NEW.preview_digest) IS DISTINCT FROM
             (OLD.preview_channel_id,OLD.preview_post_id,OLD.preview_digest))
           OR (OLD.confirmation_post_id IS NOT NULL AND NEW.confirmation_post_id IS DISTINCT FROM OLD.confirmation_post_id)
           OR (OLD.jira_issue_key IS NOT NULL AND NEW.jira_issue_key IS DISTINCT FROM OLD.jira_issue_key)
           OR (NEW.state<>OLD.state AND NOT (
             (OLD.state='PREPARED' AND NEW.state IN ('PRESENTED','CANCELLED','EXPIRED')) OR
             (OLD.state='PRESENTED' AND NEW.state IN ('CONFIRMED','CANCELLED','EXPIRED')) OR
             (OLD.state='CONFIRMED' AND NEW.state IN ('DISPATCHING','NOT_SENT','CANCELLED','EXPIRED')) OR
             (OLD.state='DISPATCHING' AND NEW.state IN ('NOT_SENT','AMBIGUOUS','CREATED')) OR
             (OLD.state='AMBIGUOUS' AND NEW.state='CREATED')
           )) THEN
          RAISE EXCEPTION 'DEV_MM_CREATE_DRAFT_TRANSITION_DENIED';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER dev_mm_create_draft_guard_trigger BEFORE UPDATE OR DELETE ON dev_mm_create_drafts
        FOR EACH ROW EXECUTE FUNCTION dev_mm_create_draft_guard();
      UPDATE platform_schema_versions SET version=295,applied_at=clock_timestamp() WHERE namespace='core' AND version=290;
    `);
  }

  async down(runner: QueryRunner): Promise<void> {
    if (!runner.isTransactionActive) throw new Error("DEV_MM_CREATE_DRAFTS_ROLLBACK_TRANSACTION_REQUIRED");
    await runner.query("LOCK TABLE dev_mm_create_drafts IN ACCESS EXCLUSIVE MODE");
    const rows = await runner.query("SELECT EXISTS(SELECT 1 FROM dev_mm_create_drafts) AS present") as { present: boolean }[];
    if (rows[0]?.present) throw new Error("DEV_MM_CREATE_DRAFTS_ROLLBACK_REQUIRES_EXPLICIT_HANDLING");
    await runner.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM platform_schema_versions WHERE namespace='core' AND version=295) THEN
          RAISE EXCEPTION 'DEV_MM_CREATE_DRAFTS_ROLLBACK_VERSION_CONFLICT';
        END IF;
      END $$;
      DROP TABLE dev_mm_create_drafts;
      DROP FUNCTION dev_mm_create_draft_guard();
      UPDATE platform_schema_versions SET version=290,applied_at=clock_timestamp() WHERE namespace='core' AND version=295;
    `);
  }
}
