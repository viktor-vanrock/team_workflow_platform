import type { MigrationInterface, QueryRunner } from "typeorm";

export class M0280DevMmAssigneeOptions1700000000280 implements MigrationInterface {
  readonly name = "M0280DevMmAssigneeOptions1700000000280";

  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM platform_schema_versions WHERE namespace='core' AND version=275) THEN
          RAISE EXCEPTION 'DEV_MM_ASSIGNEE_OPTIONS_SCHEMA_VERSION_MISMATCH';
        END IF;
      END $$;
      ALTER TABLE dev_mm_clarifications ADD COLUMN candidate_snapshots jsonb NULL;
      ALTER TABLE dev_mm_clarifications ADD CONSTRAINT dev_mm_candidate_snapshots_array
        CHECK (candidate_snapshots IS NULL OR
          (jsonb_typeof(candidate_snapshots)='array' AND
           jsonb_array_length(candidate_snapshots)=cardinality(candidate_binding_ids)));
      UPDATE dev_mm_clarifications SET state='CANCELLED',updated_at=clock_timestamp()
        WHERE state IN ('PENDING','PROCESSING') AND response_state='NOT_STARTED';
      UPDATE dev_mm_clarifications SET state='RESOLVED',response_state='UNKNOWN',updated_at=clock_timestamp()
        WHERE state='PROCESSING' AND response_state='IN_FLIGHT';
      UPDATE platform_schema_versions SET version=280,applied_at=clock_timestamp() WHERE namespace='core' AND version=275;
    `);
  }

  async down(runner: QueryRunner): Promise<void> {
    if (!runner.isTransactionActive)
      throw new Error("DEV_MM_ASSIGNEE_OPTIONS_ROLLBACK_TRANSACTION_REQUIRED");
    await runner.query("LOCK TABLE dev_mm_clarifications IN ACCESS EXCLUSIVE MODE");
    const rows = (await runner.query(
      "SELECT EXISTS(SELECT 1 FROM dev_mm_clarifications WHERE candidate_snapshots IS NOT NULL) AS present",
    )) as { present: boolean }[];
    if (rows[0]?.present)
      throw new Error("DEV_MM_ASSIGNEE_OPTIONS_ROLLBACK_REQUIRES_EXPLICIT_HANDLING");
    await runner.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM platform_schema_versions WHERE namespace='core' AND version=280) THEN
          RAISE EXCEPTION 'DEV_MM_ASSIGNEE_OPTIONS_SCHEMA_VERSION_MISMATCH';
        END IF;
      END $$;
      ALTER TABLE dev_mm_clarifications DROP CONSTRAINT dev_mm_candidate_snapshots_array;
      ALTER TABLE dev_mm_clarifications DROP COLUMN candidate_snapshots;
      UPDATE platform_schema_versions SET version=275,applied_at=clock_timestamp() WHERE namespace='core' AND version=280;
    `);
  }
}
