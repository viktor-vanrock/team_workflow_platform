import type { MigrationInterface, QueryRunner } from "typeorm";

export class M0290DevMmAgentEvidence1700000000290 implements MigrationInterface {
  readonly name = "M0290DevMmAgentEvidence1700000000290";

  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM platform_schema_versions WHERE namespace='core' AND version=285) THEN
          RAISE EXCEPTION 'DEV_MM_AGENT_EVIDENCE_VERSION_CONFLICT';
        END IF;
      END $$;
      CREATE TABLE dev_mm_agent_evidence (
        workspace_id uuid NOT NULL,
        project_id uuid NOT NULL,
        channel_id text NOT NULL,
        bot_post_id text NOT NULL,
        answer_digest text NOT NULL CHECK (answer_digest ~ '^[a-f0-9]{64}$'),
        reads jsonb NOT NULL CHECK (jsonb_typeof(reads)='array' AND jsonb_array_length(reads)<=64
          AND octet_length(reads::text)<=32768),
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (workspace_id,project_id,channel_id,bot_post_id),
        FOREIGN KEY (workspace_id,project_id,channel_id,bot_post_id)
          REFERENCES dev_mm_direct_origins(workspace_id,project_id,channel_id,bot_post_id) ON DELETE CASCADE
      );
      UPDATE platform_schema_versions SET version=290,applied_at=clock_timestamp() WHERE namespace='core' AND version=285;
    `);
  }

  async down(runner: QueryRunner): Promise<void> {
    if (!runner.isTransactionActive) throw new Error("DEV_MM_AGENT_EVIDENCE_ROLLBACK_TRANSACTION_REQUIRED");
    await runner.query("LOCK TABLE dev_mm_agent_evidence IN ACCESS EXCLUSIVE MODE");
    const rows = await runner.query("SELECT EXISTS(SELECT 1 FROM dev_mm_agent_evidence) AS present") as { present: boolean }[];
    if (rows[0]?.present) throw new Error("DEV_MM_AGENT_EVIDENCE_ROLLBACK_REQUIRES_EXPLICIT_HANDLING");
    await runner.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM platform_schema_versions WHERE namespace='core' AND version=290) THEN
          RAISE EXCEPTION 'DEV_MM_AGENT_EVIDENCE_ROLLBACK_VERSION_CONFLICT';
        END IF;
      END $$;
      DROP TABLE dev_mm_agent_evidence;
      UPDATE platform_schema_versions SET version=285,applied_at=clock_timestamp() WHERE namespace='core' AND version=290;
    `);
  }
}
