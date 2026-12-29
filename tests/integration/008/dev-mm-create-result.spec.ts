import { DataSource } from "typeorm";
import { describe, expect, it, vi } from "vitest";

import { startPostgres } from "../../../packages/platform-testkit/src/postgres.ts";
import { devMattermostChannelId } from "../../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import { DevMmAssignResultStore } from "../../../packages/runtime-composition/src/mattermost/dev-mm-assign-result-store.ts";
import { DevMmPollStore } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-store.ts";
import {
  devQaProjectId,
  devQaWorkspaceId,
} from "../../../packages/runtime-composition/src/pilot/dev-qa-config.ts";
import { POSTGRES_TEST_IMAGES } from "../../testcontainers.config.ts";

const authority = vi.hoisted(() => vi.fn());
const direct = vi.hoisted(() => vi.fn());
vi.mock(
  "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts",
  () => ({
    currentDevMmPollCreateAuthority: authority,
    currentDevMmPollAssignAuthority: authority,
  }),
);
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-direct-authority.ts", () => ({
  isDevMmDirectChannelActive: direct,
}));

const env = {
  AWP_ENVIRONMENT: "NON_PROD",
  AWP_SUPERADMIN_ENVIRONMENT: "dev",
  AWP_DEV_MATTERMOST_ENABLED: "true",
  AWP_DEV_HERMES_MM_POLLING_ENABLED: "true",
};
const owner = "11111111-1111-4111-8111-111111111111";
const principalId = "22222222-2222-4222-8222-222222222222";
const draftId = "33333333-3333-4333-8333-333333333333";
const lease = { owner, fence: "1", initialized: true, anchorPostId: null };

describe.runIf(process.env.AWP_RUN_CONTAINER_TESTS === "true")(
  "Mattermost result reservation",
  () => {
    it.each(POSTGRES_TEST_IMAGES)(
      "fences and reserves each result only once on %s",
      async (image) => {
        const postgres = await startPostgres(image);
        const source = new DataSource({ type: "postgres", url: postgres.url });
        try {
          await source.initialize();
          await source.query(`CREATE TABLE dev_mm_poll_cursors(workspace_id uuid,project_id uuid,channel_id text,
        lease_owner uuid,fence bigint,lease_until timestamptz,polling_state text);
        CREATE TABLE consumer_inbox(consumer_key text,message_id text,message_hash text,processed_at timestamptz,
          PRIMARY KEY(consumer_key,message_id));
        CREATE TABLE dev_mm_create_drafts(id uuid PRIMARY KEY,workspace_id uuid,project_id uuid,author_mm_user_id text,
          principal_id uuid,channel_id text,state text,jira_issue_key text,source_post_id text);
        CREATE TABLE dev_mm_assign_drafts(id uuid PRIMARY KEY,workspace_id uuid,project_id uuid,author_mm_user_id text,
          principal_id uuid,channel_id text,root_post_id text,source_post_id text,state text,issue_key text);
        CREATE TABLE dev_mm_poll_inbox(workspace_id uuid,project_id uuid,author_mm_user_id text,dm_attempted_at timestamptz);
        CREATE TABLE dev_mm_direct_inbox(workspace_id uuid,project_id uuid,author_mm_user_id text,delivery_attempted_at timestamptz);`);
          await source.query(
            "INSERT INTO dev_mm_poll_cursors VALUES($1,$2,$3,$4,1,clock_timestamp()+interval '1 minute','ACTIVE')",
            [devQaWorkspaceId, devQaProjectId, devMattermostChannelId, owner],
          );
          await source.query(
            "INSERT INTO dev_mm_create_drafts VALUES($1,$2,$3,$4,$5,$6,'AMBIGUOUS',NULL,$7)",
            [
              draftId,
              devQaWorkspaceId,
              devQaProjectId,
              "a".repeat(26),
              principalId,
              "b".repeat(26),
              "d".repeat(26),
            ],
          );
          authority.mockResolvedValue({ state: "ALLOWED", principalId });
          direct.mockResolvedValue(true);
          const store = new DevMmPollStore(source, env);
          const result = await store.nextCreateResult(lease, null);
          expect(result?.state).toBe("AMBIGUOUS");
          expect(
            await store.checkCreateResult(lease, { ...result!, channelId: "c".repeat(26) }, true),
          ).toBe(false);
          const attempts = await Promise.all([
            store.checkCreateResult(lease, result!, true),
            store.checkCreateResult(lease, result!, true),
          ]);
          expect(attempts.sort()).toEqual([false, true]);
          expect(await store.nextCreateResult(lease, null)).toBeNull();
          await source.query(
            "UPDATE dev_mm_create_drafts SET state='CREATED',jira_issue_key='RNDB2C-1' WHERE id=$1",
            [draftId],
          );
          expect(await store.checkCreateResult(lease, result!, false)).toBe(false);
          const created = await store.nextCreateResult(lease, null);
          expect(created?.state).toBe("CREATED");
          expect(await store.checkCreateResult(lease, created!, true)).toBe(false);
          await source.query(
            "UPDATE consumer_inbox SET processed_at=clock_timestamp()-interval '1 minute'",
          );
          await source.query("INSERT INTO dev_mm_direct_inbox VALUES($1,$2,$3,clock_timestamp())", [
            devQaWorkspaceId,
            devQaProjectId,
            result!.authorId,
          ]);
          expect(await store.checkCreateResult(lease, created!, true)).toBe(false);
          await source.query("DELETE FROM dev_mm_direct_inbox");
          authority.mockResolvedValue({ state: "DENIED" });
          expect(await store.checkCreateResult(lease, created!, true)).toBe(false);
          authority.mockResolvedValue({ state: "ALLOWED", principalId });
          await expect(
            store.checkCreateResult({ ...lease, fence: "2" }, created!, true),
          ).rejects.toThrow("LEASE_LOST");
          expect(await store.checkCreateResult(lease, created!, true)).toBe(true);
          const assignmentId = "44444444-4444-4444-8444-444444444444";
          await source.query(
            `INSERT INTO dev_mm_assign_drafts VALUES($1,$2,$3,$4,$5,$6,$7,$8,'APPLIED','RNDB2C-1')`,
            [
              assignmentId,
              devQaWorkspaceId,
              devQaProjectId,
              result!.authorId,
              principalId,
              devMattermostChannelId,
              "e".repeat(26),
              "f".repeat(26),
            ],
          );
          const assignments = new DevMmAssignResultStore(source, env);
          const assignment = (await assignments.next(lease, null))!;
          expect(await assignments.check(lease, assignment, true)).toBe(false);
          await source.query(
            "UPDATE consumer_inbox SET processed_at=clock_timestamp()-interval '1 minute'",
          );
          for (const change of [
            { authorId: "z".repeat(26) },
            { rootId: "z".repeat(26) },
            { sourcePostId: "z".repeat(26) },
          ]) {
            expect(await assignments.check(lease, { ...assignment, ...change }, true)).toBe(false);
          }
          authority.mockResolvedValue({ state: "DENIED" });
          expect(await assignments.check(lease, assignment, true)).toBe(false);
          authority.mockResolvedValue({ state: "ALLOWED", principalId });
          await expect(
            assignments.check({ ...lease, fence: "2" }, assignment, true),
          ).rejects.toThrow("LEASE_LOST");
          expect(
            (
              await Promise.all([
                assignments.check(lease, assignment, true),
                assignments.check(lease, assignment, true),
              ])
            ).sort(),
          ).toEqual([false, true]);
          expect(await assignments.next(lease, null)).toBeNull();
          await source.query(
            "DELETE FROM consumer_inbox WHERE consumer_key='dev-mm-create-result-v1'",
          );
          expect(await store.checkCreateResult(lease, created!, true)).toBe(false);
          await source.query("DELETE FROM consumer_inbox");
          expect(
            (
              await Promise.all([
                store.checkCreateResult(lease, created!, true),
                assignments.check(lease, assignment, true),
              ])
            ).sort(),
          ).toEqual([false, true]);
        } finally {
          await source.destroy();
          await postgres.stop();
        }
      },
    );
  },
);
