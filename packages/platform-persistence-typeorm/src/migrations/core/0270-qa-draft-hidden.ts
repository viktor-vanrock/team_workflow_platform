import type { MigrationInterface, QueryRunner } from "typeorm";

export class M0270QaDraftHidden1700000000270 implements MigrationInterface {
  readonly name = "M0270QaDraftHidden1700000000270";

  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM platform_schema_versions WHERE namespace='core' AND version=265) THEN
          RAISE EXCEPTION 'QA_DRAFT_HIDDEN_SCHEMA_VERSION_MISMATCH';
        END IF;
      END $$;
      ALTER TABLE intake_drafts ADD COLUMN hidden_at timestamptz NULL;
      UPDATE platform_schema_versions SET version=270,applied_at=clock_timestamp() WHERE namespace='core' AND version=265;
    `);
  }

  async down(runner: QueryRunner): Promise<void> {
    if (!runner.isTransactionActive)
      throw new Error("QA_DRAFT_HIDDEN_ROLLBACK_TRANSACTION_REQUIRED");
    await runner.query("LOCK TABLE intake_drafts IN ACCESS EXCLUSIVE MODE");
    const rows = (await runner.query(
      "SELECT EXISTS(SELECT 1 FROM intake_drafts WHERE hidden_at IS NOT NULL) AS present",
    )) as { present: boolean }[];
    if (rows[0]?.present) throw new Error("QA_DRAFT_HIDDEN_ROLLBACK_REQUIRES_EXPLICIT_HANDLING");
    await runner.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM platform_schema_versions WHERE namespace='core' AND version=270) THEN
          RAISE EXCEPTION 'QA_DRAFT_HIDDEN_SCHEMA_VERSION_MISMATCH';
        END IF;
      END $$;
      ALTER TABLE intake_drafts DROP COLUMN hidden_at;
      UPDATE platform_schema_versions SET version=265,applied_at=clock_timestamp() WHERE namespace='core' AND version=270;
    `);
  }
}
