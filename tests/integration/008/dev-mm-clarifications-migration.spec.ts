import { randomUUID } from "node:crypto";

import { DataSource } from "typeorm";
import { describe, expect, it } from "vitest";

import { M0275DevMmClarifications1700000000275 } from "../../../packages/platform-persistence-typeorm/src/migrations/core/0275-dev-mm-clarifications.ts";
import { M0280DevMmAssigneeOptions1700000000280 } from "../../../packages/platform-persistence-typeorm/src/migrations/core/0280-dev-mm-assignee-options.ts";
import { startPostgres } from "../../../packages/platform-testkit/src/postgres.ts";
import { POSTGRES_TEST_IMAGES } from "../../testcontainers.config.ts";

describe.runIf(process.env.AWP_RUN_CONTAINER_TESTS === "true")(
  "dev MM clarifications migration",
  () => {
    it.each(POSTGRES_TEST_IMAGES)(
      "enforces isolation, expiry and safe rollback on %s",
      async (image) => {
        const postgres = await startPostgres(image);
        const source = new DataSource({ type: "postgres", url: postgres.url });
        try {
          await source.initialize();
          await source.query(`
        CREATE TABLE projects(workspace_id uuid NOT NULL,id uuid NOT NULL,PRIMARY KEY(workspace_id,id));
        CREATE TABLE identities(id uuid PRIMARY KEY);
        CREATE TABLE platform_schema_versions(namespace text PRIMARY KEY,version integer,applied_at timestamptz);
        INSERT INTO platform_schema_versions VALUES('core',270,clock_timestamp());
      `);
          const runner = source.createQueryRunner();
          await runner.connect();
          await runner.startTransaction();
          try {
            const migration = new M0275DevMmClarifications1700000000275();
            await migration.up(runner);
            const workspace = randomUUID(),
              project = randomUUID(),
              principal = randomUUID();
            await runner.query("INSERT INTO projects VALUES($1,$2)", [workspace, project]);
            await runner.query("INSERT INTO identities VALUES($1)", [principal]);
            const insert = `INSERT INTO dev_mm_clarifications
          (id,workspace_id,project_id,principal_id,author_mm_user_id,source_post_id,request_kind,candidate_binding_ids,expires_at)
          VALUES($1,$2,$3,$4,$5,$6,'ASSIGNED_COUNT',$7,clock_timestamp()+interval '9 minutes')`;
            const params = [
              randomUUID(),
              workspace,
              project,
              principal,
              "a".repeat(26),
              "b".repeat(26),
              [randomUUID(), randomUUID()],
            ];
            await runner.query(insert, params);
            await runner.query("SAVEPOINT duplicate_author");
            await expect(
              runner.query(insert, [randomUUID(), ...params.slice(1)]),
            ).rejects.toThrow();
            await runner.query("ROLLBACK TO SAVEPOINT duplicate_author");
            await runner.query("SAVEPOINT invalid_candidates");
            await expect(
              runner.query(insert, [
                randomUUID(),
                workspace,
                project,
                principal,
                "c".repeat(26),
                params[5],
                [randomUUID()],
              ]),
            ).rejects.toThrow();
            await runner.query("ROLLBACK TO SAVEPOINT invalid_candidates");
            await runner.query("SAVEPOINT partial_prompt");
            await expect(
              runner.query("UPDATE dev_mm_clarifications SET dm_channel_id=$1 WHERE id=$2", [
                "d".repeat(26),
                params[0],
              ]),
            ).rejects.toThrow();
            await runner.query("ROLLBACK TO SAVEPOINT partial_prompt");
            await runner.query("SAVEPOINT partial_reply");
            await expect(
              runner.query("UPDATE dev_mm_clarifications SET state='PROCESSING' WHERE id=$1", [
                params[0],
              ]),
            ).rejects.toThrow();
            await runner.query("ROLLBACK TO SAVEPOINT partial_reply");
            await runner.query("SAVEPOINT populated_rollback");
            await expect(migration.down(runner)).rejects.toThrow(
              "DEV_MM_CLARIFICATION_ROLLBACK_REQUIRES_EXPLICIT_HANDLING",
            );
            await runner.query("ROLLBACK TO SAVEPOINT populated_rollback");
            const options = new M0280DevMmAssigneeOptions1700000000280();
            await options.up(runner);
            expect(await runner.query("SELECT state FROM dev_mm_clarifications WHERE id=$1", [params[0]]))
              .toEqual([{ state: "CANCELLED" }]);
            await runner.query("SAVEPOINT mismatched_snapshots");
            await expect(
              runner.query("UPDATE dev_mm_clarifications SET candidate_snapshots=$1::jsonb WHERE id=$2", [
                JSON.stringify([{}]), params[0],
              ]),
            ).rejects.toThrow();
            await runner.query("ROLLBACK TO SAVEPOINT mismatched_snapshots");
            await runner.query("UPDATE dev_mm_clarifications SET candidate_snapshots=$1::jsonb WHERE id=$2", [
              JSON.stringify([{}, {}]), params[0],
            ]);
            await runner.query("SAVEPOINT options_rollback");
            await expect(options.down(runner)).rejects.toThrow(
              "DEV_MM_ASSIGNEE_OPTIONS_ROLLBACK_REQUIRES_EXPLICIT_HANDLING",
            );
            await runner.query("ROLLBACK TO SAVEPOINT options_rollback");
            await runner.query("UPDATE dev_mm_clarifications SET candidate_snapshots=NULL");
            await options.down(runner);
            await runner.query("DELETE FROM dev_mm_clarifications");
            await migration.down(runner);
            expect(
              await runner.query(
                "SELECT version FROM platform_schema_versions WHERE namespace='core'",
              ),
            ).toEqual([{ version: 270 }]);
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
  },
);
