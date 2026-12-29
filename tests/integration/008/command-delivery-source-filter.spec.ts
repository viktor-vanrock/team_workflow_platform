import { DataSource } from "typeorm";
import { describe, expect, it } from "vitest";

import { TypeOrmCommandDeliveryStore } from "../../../packages/platform-persistence-typeorm/src/command-delivery.store.ts";
import { TypeOrmCommandOutboxRepository } from "../../../packages/platform-persistence-typeorm/src/command-outbox.repository.ts";
import { startPostgres } from "../../../packages/platform-testkit/src/postgres.ts";
import { POSTGRES_TEST_IMAGES } from "../../testcontainers.config.ts";

describe.runIf(process.env.AWP_RUN_CONTAINER_TESTS === "true")(
  "local worker source isolation",
  () => {
    it.each(POSTGRES_TEST_IMAGES)(
      "excludes Mattermost drafts from claim and recovery on %s",
      async (image) => {
        const postgres = await startPostgres(image);
        const source = new DataSource({ type: "postgres", url: postgres.url });
        try {
          await source.initialize();
          await source.query(`CREATE TABLE connector_commands(id uuid PRIMARY KEY,workspace_id uuid,project_id uuid,
        capability_key text,operation text,state text,payload jsonb);
        CREATE TABLE command_outbox(id uuid PRIMARY KEY,command_id uuid,workspace_id uuid,project_id uuid,
          state text,available_at timestamptz,lease_until timestamptz,next_republish_at timestamptz);`);
          const workspace = "11111111-1111-4111-8111-111111111111";
          const project = "22222222-2222-4222-8222-222222222222";
          for (const [index, key] of [
            "mattermostCreateDraftId",
            "mattermostAssignDraftId",
          ].entries()) {
            for (const [offset, state] of [
              [0, "QUEUED"],
              [2, "DISPATCHED"],
            ] as const) {
              const commandId = `00000000-0000-4000-8000-${String(index + offset + 1).padStart(12, "0")}`;
              const outboxId = `10000000-0000-4000-8000-${String(index + offset + 1).padStart(12, "0")}`;
              await source.query(
                "INSERT INTO connector_commands VALUES($1,$2,$3,'operational-work-item','request.assign',$4,$5)",
                [
                  commandId,
                  workspace,
                  project,
                  state,
                  {
                    metadata: {
                      source: { [key]: "draft" },
                      executionLeaseExpiresAt: "2020-01-01T00:00:00.000Z",
                    },
                  },
                ],
              );
              await source.query(
                "INSERT INTO command_outbox VALUES($1,$2,$3,$4,$5,clock_timestamp(),NULL,NULL)",
                [
                  outboxId,
                  commandId,
                  workspace,
                  project,
                  state === "QUEUED" ? "READY" : "ACKNOWLEDGED",
                ],
              );
            }
          }
          const filter = {
            mattermostCreateSource: "EXCLUDE",
            mattermostAssignSource: "EXCLUDE",
          } as const;
          const now = new Date();
          expect(await source.query("SELECT id FROM connector_commands")).toHaveLength(4);
          expect(
            await new TypeOrmCommandOutboxRepository(source).claimInTransaction(
              source.manager,
              now,
              new Date(now.getTime() + 1000),
              10,
              ["operational-work-item"],
              filter,
            ),
          ).toEqual([]);
          expect(
            await new TypeOrmCommandDeliveryStore(source).recoverExpired(now, 10, filter),
          ).toEqual([]);
          expect(await source.query("SELECT state FROM connector_commands ORDER BY id")).toEqual([
            { state: "QUEUED" },
            { state: "QUEUED" },
            { state: "DISPATCHED" },
            { state: "DISPATCHED" },
          ]);
        } finally {
          await source.destroy();
          await postgres.stop();
        }
      },
      120_000,
    );
  },
);
