import type { MigrationInterface, QueryRunner } from "typeorm";

export class M3060JiraDraftCreateFence1700000003060 implements MigrationInterface {
  readonly name = "M3060JiraDraftCreateFence1700000003060";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE jira_draft_create_fences (
        draft_id uuid PRIMARY KEY,
        owner_effect_id text NOT NULL,
        created_at timestamptz NOT NULL
      );
      UPDATE platform_schema_versions SET version=3060,applied_at=clock_timestamp() WHERE namespace='connector:jira';
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP TABLE jira_draft_create_fences;
      UPDATE platform_schema_versions SET version=3050,applied_at=clock_timestamp() WHERE namespace='connector:jira';
    `);
  }
}
