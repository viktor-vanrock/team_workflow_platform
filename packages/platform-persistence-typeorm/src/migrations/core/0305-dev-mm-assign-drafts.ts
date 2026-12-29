import type { MigrationInterface, QueryRunner } from "typeorm";

export class M0305DevMmAssignDrafts1700000000305 implements MigrationInterface {
  readonly name = "M0305DevMmAssignDrafts1700000000305";

  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM platform_schema_versions WHERE namespace='core' AND version=300) THEN
          RAISE EXCEPTION 'DEV_MM_ASSIGN_DRAFT_VERSION_CONFLICT';
        END IF;
      END $$;
      CREATE TABLE dev_mm_assign_drafts (
        id uuid PRIMARY KEY,
        workspace_id uuid NOT NULL,
        project_id uuid NOT NULL,
        principal_id uuid NOT NULL REFERENCES identities(id),
        author_mm_user_id text NOT NULL CHECK (author_mm_user_id ~ '^[a-z0-9]{26}$'),
        channel_id text NOT NULL CHECK (channel_id ~ '^[a-z0-9]{26}$'),
        root_post_id text NOT NULL CHECK (root_post_id ~ '^[a-z0-9]{26}$'),
        source_post_id text NOT NULL CHECK (source_post_id ~ '^[a-z0-9]{26}$'),
        preview_post_id text NULL CHECK (preview_post_id ~ '^[a-z0-9]{26}$'),
        preview_digest text NULL CHECK (preview_digest ~ '^[a-f0-9]{64}$'),
        confirmation_post_id text NULL CHECK (confirmation_post_id ~ '^[a-z0-9]{26}$'),
        issue_key text NOT NULL CHECK (issue_key ~ '^RNDB2C-[1-9][0-9]{0,15}$'),
        issue_summary text NOT NULL CHECK (length(issue_summary) BETWEEN 1 AND 1000),
        previous_assignee text NULL CHECK (previous_assignee ~ '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$'),
        next_principal_id uuid NOT NULL REFERENCES identities(id),
        next_assignee text NOT NULL CHECK (next_assignee ~ '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$'),
        state text NOT NULL CHECK (state IN ('PREPARED','PRESENTED','CONFIRMED','DISPATCHING','NOT_SENT','AMBIGUOUS','APPLIED','CANCELLED','EXPIRED')),
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        expires_at timestamptz NOT NULL,
        UNIQUE (workspace_id,project_id,author_mm_user_id,source_post_id),
        FOREIGN KEY (workspace_id,project_id) REFERENCES projects(workspace_id,id),
        CHECK (expires_at>created_at),
        CHECK ((preview_post_id IS NULL)=(preview_digest IS NULL)),
        CHECK (state NOT IN ('PRESENTED','CONFIRMED','DISPATCHING','NOT_SENT','AMBIGUOUS','APPLIED') OR preview_post_id IS NOT NULL),
        CHECK (state NOT IN ('CONFIRMED','DISPATCHING','NOT_SENT','AMBIGUOUS','APPLIED') OR confirmation_post_id IS NOT NULL)
      );
      CREATE UNIQUE INDEX dev_mm_assign_one_confirmation ON dev_mm_assign_drafts
        (workspace_id,project_id,author_mm_user_id,confirmation_post_id) WHERE confirmation_post_id IS NOT NULL;
      CREATE UNIQUE INDEX dev_mm_assign_unresolved_issue ON dev_mm_assign_drafts
        (workspace_id,project_id,issue_key) WHERE state IN ('DISPATCHING','AMBIGUOUS');
      CREATE INDEX dev_mm_assign_expiry ON dev_mm_assign_drafts (expires_at) WHERE state IN ('PREPARED','PRESENTED');
      CREATE FUNCTION dev_mm_assign_draft_guard() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP='DELETE' THEN
          IF OLD.state IN ('CONFIRMED','DISPATCHING','NOT_SENT','AMBIGUOUS','APPLIED') THEN
            RAISE EXCEPTION 'DEV_MM_ASSIGN_DRAFT_DELETE_DENIED';
          END IF;
          RETURN OLD;
        END IF;
        IF (NEW.id,NEW.workspace_id,NEW.project_id,NEW.principal_id,NEW.author_mm_user_id,
            NEW.channel_id,NEW.root_post_id,NEW.source_post_id,NEW.issue_key,NEW.issue_summary,
            NEW.previous_assignee,NEW.next_principal_id,NEW.next_assignee,NEW.created_at,NEW.expires_at)
           IS DISTINCT FROM
           (OLD.id,OLD.workspace_id,OLD.project_id,OLD.principal_id,OLD.author_mm_user_id,
            OLD.channel_id,OLD.root_post_id,OLD.source_post_id,OLD.issue_key,OLD.issue_summary,
            OLD.previous_assignee,OLD.next_principal_id,OLD.next_assignee,OLD.created_at,OLD.expires_at)
           OR (OLD.preview_post_id IS NOT NULL AND
             (NEW.preview_post_id,NEW.preview_digest) IS DISTINCT FROM (OLD.preview_post_id,OLD.preview_digest))
           OR (OLD.confirmation_post_id IS NOT NULL AND NEW.confirmation_post_id IS DISTINCT FROM OLD.confirmation_post_id)
           OR (NEW.state<>OLD.state AND NOT (
             (OLD.state='PREPARED' AND NEW.state IN ('PRESENTED','CANCELLED','EXPIRED')) OR
             (OLD.state='PRESENTED' AND NEW.state IN ('CONFIRMED','CANCELLED','EXPIRED')) OR
             (OLD.state='CONFIRMED' AND NEW.state IN ('DISPATCHING','NOT_SENT','CANCELLED','EXPIRED')) OR
             (OLD.state='DISPATCHING' AND NEW.state IN ('NOT_SENT','AMBIGUOUS','APPLIED'))
           )) THEN
          RAISE EXCEPTION 'DEV_MM_ASSIGN_DRAFT_TRANSITION_DENIED';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER dev_mm_assign_draft_guard_trigger BEFORE UPDATE OR DELETE ON dev_mm_assign_drafts
        FOR EACH ROW EXECUTE FUNCTION dev_mm_assign_draft_guard();
      UPDATE platform_schema_versions SET version=305,applied_at=clock_timestamp() WHERE namespace='core' AND version=300;
    `);
  }

  async down(runner: QueryRunner): Promise<void> {
    if (!runner.isTransactionActive) throw new Error("DEV_MM_ASSIGN_ROLLBACK_TRANSACTION_REQUIRED");
    await runner.query("LOCK TABLE dev_mm_assign_drafts IN ACCESS EXCLUSIVE MODE");
    const rows = (await runner.query(
      "SELECT EXISTS(SELECT 1 FROM dev_mm_assign_drafts) AS present",
    )) as { present: boolean }[];
    if (rows[0]?.present) throw new Error("DEV_MM_ASSIGN_ROLLBACK_REQUIRES_EXPLICIT_HANDLING");
    await runner.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM platform_schema_versions WHERE namespace='core' AND version=305) THEN
          RAISE EXCEPTION 'DEV_MM_ASSIGN_DRAFT_ROLLBACK_VERSION_CONFLICT';
        END IF;
      END $$;
      DROP TABLE dev_mm_assign_drafts;
      DROP FUNCTION dev_mm_assign_draft_guard();
      UPDATE platform_schema_versions SET version=300,applied_at=clock_timestamp() WHERE namespace='core' AND version=305;
    `);
  }
}
