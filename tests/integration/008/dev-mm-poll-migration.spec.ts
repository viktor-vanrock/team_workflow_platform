import { DataSource } from "typeorm";
import { describe, expect, it } from "vitest";

import { M0260DevMmPoll1700000000260 } from "../../../packages/platform-persistence-typeorm/src/migrations/core/0260-dev-mm-poll.ts";
import { startPostgres } from "../../../packages/platform-testkit/src/postgres.ts";
import { POSTGRES_TEST_IMAGES } from "../../testcontainers.config.ts";

describe.runIf(process.env.AWP_RUN_CONTAINER_TESTS === "true")("dev MM poll migration", () => {
  it.each(POSTGRES_TEST_IMAGES)(
    "creates scoped state and refuses destructive rollback on %s",
    async (image) => {
      const postgres = await startPostgres(image);
      const source = new DataSource({ type: "postgres", url: postgres.url });
      try {
        await source.initialize();
        await source.query(`CREATE TABLE projects(workspace_id uuid NOT NULL,id uuid NOT NULL,PRIMARY KEY(workspace_id,id));
        CREATE TABLE platform_schema_versions(namespace text PRIMARY KEY,version integer,applied_at timestamptz);
        INSERT INTO platform_schema_versions VALUES('core',255,clock_timestamp());`);
        const runner = source.createQueryRunner();
        await runner.connect();
        await runner.startTransaction();
        try {
          const migration = new M0260DevMmPoll1700000000260();
          await migration.up(runner);
          expect(
            await runner.query(
              "SELECT version FROM platform_schema_versions WHERE namespace='core'",
            ),
          ).toEqual([{ version: 260 }]);
          const workspace = "00000000-0000-4000-8000-000000000001";
          const project = "00000000-0000-4000-8000-000000000002";
          await runner.query("INSERT INTO projects VALUES($1,$2)", [workspace, project]);
          await runner.query(
            "INSERT INTO dev_mm_poll_cursors(workspace_id,project_id,channel_id) VALUES($1,$2,'channel')",
            [workspace, project],
          );
          await runner.query(
            "INSERT INTO dev_mm_poll_inbox(workspace_id,project_id,channel_id,post_id,author_mm_user_id) VALUES($1,$2,'channel','post','user')",
            [workspace, project],
          );
          await expect(migration.down(runner)).rejects.toThrow(
            "DEV_MM_POLL_ROLLBACK_REQUIRES_EXPLICIT_HANDLING",
          );
          await runner.query("DELETE FROM dev_mm_poll_inbox; DELETE FROM dev_mm_poll_cursors");
          await migration.down(runner);
          expect(
            await runner.query(
              "SELECT version FROM platform_schema_versions WHERE namespace='core'",
            ),
          ).toEqual([{ version: 255 }]);
        } finally {
          await runner.rollbackTransaction();
          await runner.release();
        }
      } finally {
        await source.destroy();
        await postgres.stop();
      }
    },
    120_000,
  );
});
