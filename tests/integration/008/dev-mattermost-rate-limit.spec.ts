import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import { reserveDevMattermostRateSlot } from "../../../packages/runtime-composition/src/mattermost/dev-mattermost-rate-limit.ts";
import { startUs3DatabaseFixture, stopUs3DatabaseFixture } from "../../support/002-us3-database.ts";
import { POSTGRES_TEST_IMAGES } from "../../testcontainers.config.ts";

const env = {
  AWP_ENVIRONMENT: "NON_PROD",
  AWP_SUPERADMIN_ENVIRONMENT: "dev",
  AWP_DEV_MATTERMOST_ENABLED: "true",
};
const scope = {
  workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c",
  projectId: "014a1180-bd9d-4904-9b77-91e917967aaa",
};

describe.runIf(process.env.AWP_RUN_CONTAINER_TESTS === "true")("dev Mattermost rate ledger", () => {
  it.each(POSTGRES_TEST_IMAGES)(
    "serializes workers and limits invocations on %s",
    async (image) => {
      const fixture = await startUs3DatabaseFixture({ postgresImage: image });
      try {
        await fixture.source.query(
          "INSERT INTO workspaces(id,key,name,state) VALUES($1,'rate-test','QA','ACTIVE')",
          [scope.workspaceId],
        );
        await fixture.source.query(
          "INSERT INTO projects(id,workspace_id,key,name,state,classification_key) VALUES($1,$2,'rate-test','QA','ACTIVE','INTERNAL')",
          [scope.projectId, scope.workspaceId],
        );
        for (let index = 0; index < 11; index++) {
          const id = `intent-${index}`;
          await fixture.source.query(
            "INSERT INTO notification_intents(id,workspace_id,project_id,dedupe_key,source_event_ref,target,target_hash,payload_hash,render_hash,command_id,state,expires_at,row_version,created_at) VALUES($1,$2,$3,$1,'event','{}','target','payload','render',$4,'QUEUED',clock_timestamp()+interval '15 minutes',1,clock_timestamp())",
            [id, scope.workspaceId, scope.projectId, randomUUID()],
          );
          if (index < 9)
            await fixture.source.query(
              "INSERT INTO notification_delivery_attempts(notification_intent_id,attempt,fence,started_at,effect_invocation_started_at,outcome) VALUES($1,1,1,clock_timestamp(),clock_timestamp(),'INVOKED')",
              [id],
            );
        }
        const results = await Promise.allSettled(
          [9, 10].map((index) =>
            fixture.source.transaction("SERIALIZABLE", async (manager) => {
              const at = await reserveDevMattermostRateSlot(manager, scope, env);
              await manager.query(
                "INSERT INTO notification_delivery_attempts(notification_intent_id,attempt,fence,started_at,effect_invocation_started_at,outcome) VALUES($1,1,1,$2,$2,'INVOKED')",
                [`intent-${index}`, at],
              );
            }),
          ),
        );
        expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
        const rows = await fixture.source.query(
          "SELECT count(*)::integer AS count FROM notification_delivery_attempts",
        );
        expect(rows[0].count).toBe(10);
        await expect(
          fixture.source.transaction(
            "SERIALIZABLE",
            async (manager) => await reserveDevMattermostRateSlot(manager, scope, env),
          ),
        ).rejects.toThrow("DEV_MATTERMOST_RATE_LIMITED");
        await expect(
          fixture.source.transaction(
            "SERIALIZABLE",
            async (manager) =>
              await reserveDevMattermostRateSlot(manager, scope, {
                ...env,
                AWP_DEV_MATTERMOST_ENABLED: "false",
              }),
          ),
        ).rejects.toThrow("DEV_MATTERMOST_RATE_SCOPE_DENIED");
      } finally {
        await stopUs3DatabaseFixture(fixture);
      }
    },
    120_000,
  );
});
