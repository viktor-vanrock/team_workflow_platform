import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createPlatformDataSource,
  migrationClasses,
} from "../../../packages/platform-persistence-typeorm/src/index.ts";
import {
  type RunningPostgres,
  startPostgres,
} from "../../../packages/platform-testkit/src/postgres.ts";
import {
  qaJiraGitLabLocalComposition,
  qaJiraGitLabLocalMigrationRegistry,
} from "../../../packages/runtime-composition/src/gitlab/composition.ts";
import { createCorporateQaNotificationProducer } from "../../../packages/runtime-composition/src/mattermost/corporate-notification-producer.ts";
import { POSTGRES_TEST_IMAGES } from "../../testcontainers.config.ts";

describe.runIf(process.env.AWP_RUN_CONTAINER_TESTS === "true").each(POSTGRES_TEST_IMAGES)(
  "dev Mattermost skip transaction on %s",
  (image) => {
    const workspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
    const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
    let postgres: RunningPostgres;
    let source: ReturnType<typeof createPlatformDataSource>;
    beforeAll(async () => {
      postgres = await startPostgres(image);
      source = createPlatformDataSource({
        url: postgres.url,
        entities: qaJiraGitLabLocalComposition.entities,
        migrations: migrationClasses(qaJiraGitLabLocalMigrationRegistry),
      });
      await source.initialize();
      await source.runMigrations({ transaction: "all" });
      await source.query(
        "INSERT INTO workspaces(id,key,name,state) VALUES($1,'dev-mm-skip','fixture','ACTIVE')",
        [workspaceId],
      );
      await source.query(
        "INSERT INTO projects(id,workspace_id,key,name,state,classification_key) VALUES($1,$2,'dev-mm-skip','fixture','ACTIVE','INTERNAL')",
        [projectId, workspaceId],
      );
      await source.query(
        "INSERT INTO identities(id,issuer,subject,kind,display_name) VALUES($1,'urn:awp:bootstrap','dev-mattermost-connector','SERVICE','fixture')",
        [randomUUID()],
      );
    }, 120_000);
    afterAll(async () => {
      if (source?.isInitialized) await source.destroy();
      await postgres?.stop();
    });
    it("records skip and audit atomically and leaves an event pending when audit fails", async () => {
      const expired = randomUUID();
      const invalid = randomUUID();
      await source.query(
        "INSERT INTO event_outbox(id,workspace_id,project_id,event_type,envelope,envelope_hash,state,created_at) VALUES($1,$2,$3,'qa.request.accepted','{}','invalid','READY',clock_timestamp()-interval '901 seconds'),($4,$2,$3,'qa.request.accepted','{}','invalid','READY',clock_timestamp())",
        [expired, workspaceId, projectId, invalid],
      );
      const producer = createCorporateQaNotificationProducer({
        source,
        environment: {
          profile: "non-local",
          environmentScope: "NON_PROD",
          deployment: { workspaceId, projectIds: [projectId] },
        },
        env: {
          AWP_ENVIRONMENT: "NON_PROD",
          AWP_SUPERADMIN_ENVIRONMENT: "dev",
          AWP_DEV_MATTERMOST_ENABLED: "true",
        },
        grants: [],
        guard: { assertCommandAllowed: async () => undefined },
      } as never);
      expect(await producer.run()).toBe(1);
      const rows = await source.query(
        "SELECT outcome,reason_code,attributes FROM audit_events WHERE action='dev.mattermost.notification.skip'",
      );
      expect(rows).toEqual([
        expect.objectContaining({
          outcome: "SUCCEEDED",
          reason_code: "EXPIRED",
          attributes: { status: "SKIPPED", code: "EXPIRED", eventId: expired },
        }),
      ]);
      expect(
        await source.query(
          "SELECT message_id FROM consumer_inbox WHERE consumer_key='corporate-qa-confirmation-notify' AND message_id=$1",
          [expired],
        ),
      ).toHaveLength(1);
      await source.query(
        "CREATE FUNCTION reject_mm_skip_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='dev.mattermost.notification.skip' THEN RAISE EXCEPTION 'audit blocked'; END IF; RETURN NEW; END $$",
      );
      await source.query(
        "CREATE TRIGGER reject_mm_skip_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION reject_mm_skip_audit()",
      );
      await expect(producer.run()).rejects.toThrow();
      expect(
        await source.query(
          "SELECT message_id FROM consumer_inbox WHERE consumer_key='corporate-qa-confirmation-notify' AND message_id=$1",
          [invalid],
        ),
      ).toHaveLength(0);
      await source.query("DROP TRIGGER reject_mm_skip_audit ON audit_events");
      expect(await producer.run()).toBe(1);
      expect(
        await source.query(
          "SELECT reason_code FROM audit_events WHERE action='dev.mattermost.notification.skip' AND attributes->>'eventId'=$1",
          [invalid],
        ),
      ).toEqual([{ reason_code: "EVENT_INVALID" }]);
    });
  },
);
