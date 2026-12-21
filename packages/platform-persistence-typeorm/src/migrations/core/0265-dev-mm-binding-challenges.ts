import type { MigrationInterface, QueryRunner } from "typeorm";

export class M0265DevMmBindingChallenges1700000000265 implements MigrationInterface {
  readonly name = "M0265DevMmBindingChallenges1700000000265";

  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM platform_schema_versions
          WHERE namespace = 'core' AND version = 260
        ) THEN
          RAISE EXCEPTION 'DEV_MM_BIND_SCHEMA_VERSION_MISMATCH';
        END IF;
      END $$;

      CREATE TABLE dev_mm_binding_challenges (
        id uuid PRIMARY KEY,
        workspace_id uuid NOT NULL,
        project_id uuid NOT NULL,
        connection_header_id uuid NOT NULL,
        provider_namespace text NOT NULL,
        external_user_id text NOT NULL
          CHECK (external_user_id ~ '^[a-z0-9]{26}$'),
        token_hash bytea NOT NULL CHECK (octet_length(token_hash) = 32),
        code_verifier bytea NOT NULL CHECK (octet_length(code_verifier) = 32),
        state text NOT NULL DEFAULT 'PENDING'
          CHECK (state IN ('PENDING', 'CONSUMED', 'EXPIRED', 'REVOKED', 'LOCKED')),
        failed_attempts integer NOT NULL DEFAULT 0
          CHECK (failed_attempts BETWEEN 0 AND 5),
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        expires_at timestamptz NOT NULL,
        consumed_at timestamptz NULL,
        consumed_by uuid NULL REFERENCES identities(id),
        CHECK (expires_at > created_at AND expires_at <= created_at + interval '10 minutes'),
        CHECK (
          (state = 'CONSUMED' AND consumed_at IS NOT NULL AND consumed_by IS NOT NULL)
          OR
          (state <> 'CONSUMED' AND consumed_at IS NULL AND consumed_by IS NULL)
        ),
        CHECK (failed_attempts < 5 OR state = 'LOCKED'),
        FOREIGN KEY (workspace_id, project_id)
          REFERENCES projects(workspace_id, id),
        FOREIGN KEY (workspace_id, connection_header_id)
          REFERENCES connection_headers(workspace_id, id)
      );

      CREATE UNIQUE INDEX dev_mm_binding_challenge_token_uq
        ON dev_mm_binding_challenges(token_hash);

      CREATE UNIQUE INDEX dev_mm_binding_challenge_pending_uq
        ON dev_mm_binding_challenges(
          workspace_id, project_id, connection_header_id,
          provider_namespace, external_user_id
        ) WHERE state = 'PENDING';

      CREATE INDEX dev_mm_binding_challenge_expiry_idx
        ON dev_mm_binding_challenges(expires_at)
        WHERE state = 'PENDING';

      UPDATE platform_schema_versions
      SET version = 265, applied_at = clock_timestamp()
      WHERE namespace = 'core' AND version = 260;
    `);
  }

  async down(runner: QueryRunner): Promise<void> {
    if (!runner.isTransactionActive) throw new Error("DEV_MM_BIND_ROLLBACK_TRANSACTION_REQUIRED");
    await runner.query(`
      LOCK TABLE dev_mm_binding_challenges IN ACCESS EXCLUSIVE MODE;

      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM platform_schema_versions
          WHERE namespace = 'core' AND version = 265
        ) THEN
          RAISE EXCEPTION 'DEV_MM_BIND_SCHEMA_VERSION_MISMATCH';
        END IF;
        IF EXISTS (SELECT 1 FROM dev_mm_binding_challenges) THEN
          RAISE EXCEPTION 'DEV_MM_BIND_ROLLBACK_REQUIRES_EXPLICIT_HANDLING';
        END IF;
      END $$;

      DROP TABLE dev_mm_binding_challenges;

      UPDATE platform_schema_versions
      SET version = 260, applied_at = clock_timestamp()
      WHERE namespace = 'core' AND version = 265;
    `);
  }
}
