import { randomUUID } from "node:crypto";

import { DataSource } from "typeorm";
import { describe, expect, it } from "vitest";

import { M0265DevMmBindingChallenges1700000000265 } from "../../../packages/platform-persistence-typeorm/src/migrations/core/0265-dev-mm-binding-challenges.ts";
import { startPostgres } from "../../../packages/platform-testkit/src/postgres.ts";
import { POSTGRES_TEST_IMAGES } from "../../testcontainers.config.ts";

describe.runIf(process.env.AWP_RUN_CONTAINER_TESTS === "true")("dev MM binding migration", () => {
  it.each(POSTGRES_TEST_IMAGES)(
    "enforces challenge constraints and safe rollback on %s",
    async (image) => {
      const postgres = await startPostgres(image);
      const source = new DataSource({ type: "postgres", url: postgres.url });
      try {
        await source.initialize();
        await source.query(`
        CREATE TABLE projects(workspace_id uuid NOT NULL,id uuid NOT NULL,PRIMARY KEY(workspace_id,id));
        CREATE TABLE connection_headers(workspace_id uuid NOT NULL,id uuid NOT NULL,PRIMARY KEY(workspace_id,id));
        CREATE TABLE identities(id uuid PRIMARY KEY);
        CREATE TABLE platform_schema_versions(namespace text PRIMARY KEY,version integer,applied_at timestamptz);
        INSERT INTO platform_schema_versions VALUES('core',260,clock_timestamp());
      `);
        const runner = source.createQueryRunner();
        await runner.connect();
        await runner.startTransaction();
        try {
          const migration = new M0265DevMmBindingChallenges1700000000265();
          await migration.up(runner);
          expect(
            await runner.query(
              "SELECT version FROM platform_schema_versions WHERE namespace='core'",
            ),
          ).toEqual([{ version: 265 }]);
          const workspace = randomUUID();
          const project = randomUUID();
          const connection = randomUUID();
          await runner.query("INSERT INTO projects VALUES($1,$2)", [workspace, project]);
          await runner.query("INSERT INTO connection_headers VALUES($1,$2)", [
            workspace,
            connection,
          ]);
          const insert = `INSERT INTO dev_mm_binding_challenges
          (id,workspace_id,project_id,connection_header_id,provider_namespace,external_user_id,token_hash,code_verifier,expires_at)
          VALUES($1,$2,$3,$4,'namespace',$5,$6,$7,clock_timestamp()+interval '9 minutes')`;
          const params = [
            randomUUID(),
            workspace,
            project,
            connection,
            "a".repeat(26),
            Buffer.alloc(32, 1),
            Buffer.alloc(32, 2),
          ];
          await runner.query(insert, params);
          await runner.query("SAVEPOINT duplicate_subject");
          await expect(
            runner.query(insert, [
              randomUUID(),
              workspace,
              project,
              connection,
              params[4],
              Buffer.alloc(32, 3),
              params[6],
            ]),
          ).rejects.toThrow();
          await runner.query("ROLLBACK TO SAVEPOINT duplicate_subject");
          await runner.query("SAVEPOINT destructive_down");
          await expect(migration.down(runner)).rejects.toThrow(
            "DEV_MM_BIND_ROLLBACK_REQUIRES_EXPLICIT_HANDLING",
          );
          await runner.query("ROLLBACK TO SAVEPOINT destructive_down");
          await runner.query("DELETE FROM dev_mm_binding_challenges");
          await migration.down(runner);
          expect(
            await runner.query(
              "SELECT version FROM platform_schema_versions WHERE namespace='core'",
            ),
          ).toEqual([{ version: 260 }]);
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
