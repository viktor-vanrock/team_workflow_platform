import { DataSource } from "typeorm";
import { describe, expect, it } from "vitest";

import { M0260DevMmPoll1700000000260 } from "../../../packages/platform-persistence-typeorm/src/migrations/core/0260-dev-mm-poll.ts";
import { M0285DevMmDialogueChoice1700000000285 } from "../../../packages/platform-persistence-typeorm/src/migrations/core/0285-dev-mm-dialogue-choice.ts";
import { startPostgres } from "../../../packages/platform-testkit/src/postgres.ts";
import { devMattermostChannelId } from "../../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import { DevMmPollStore } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-store.ts";
import {
  devQaProjectId,
  devQaWorkspaceId,
} from "../../../packages/runtime-composition/src/pilot/dev-qa-config.ts";
import { POSTGRES_TEST_IMAGES } from "../../testcontainers.config.ts";

const env = {
  AWP_ENVIRONMENT: "NON_PROD",
  AWP_SUPERADMIN_ENVIRONMENT: "dev",
  AWP_DEV_MATTERMOST_ENABLED: "true",
  AWP_DEV_HERMES_MM_POLLING_ENABLED: "true",
};
const ownerA = "00000000-0000-4000-8000-000000000001";
const ownerB = "00000000-0000-4000-8000-000000000002";
const anchor = "a".repeat(26);
const post = "b".repeat(26);
const author = "c".repeat(26);

describe.runIf(process.env.AWP_RUN_CONTAINER_TESTS === "true")(
  "dev MM polling lease and inbox",
  () => {
    it.each(POSTGRES_TEST_IMAGES)(
      "fences workers and never reserves a DM twice on %s",
      async (image) => {
        const postgres = await startPostgres(image);
        const source = new DataSource({ type: "postgres", url: postgres.url });
        try {
          await source.initialize();
          await source.query(
            "CREATE TABLE projects(workspace_id uuid NOT NULL,id uuid NOT NULL,PRIMARY KEY(workspace_id,id)); CREATE TABLE platform_schema_versions(namespace text PRIMARY KEY,version integer,applied_at timestamptz); INSERT INTO platform_schema_versions VALUES('core',255,clock_timestamp())",
          );
          await source.query("INSERT INTO projects VALUES($1,$2)", [
            devQaWorkspaceId,
            devQaProjectId,
          ]);
          await new M0260DevMmPoll1700000000260().up(source.createQueryRunner());
          await source.query(`CREATE TABLE identities(id uuid PRIMARY KEY);
            CREATE TABLE dev_mm_clarifications(id uuid PRIMARY KEY);
            UPDATE platform_schema_versions SET version=280 WHERE namespace='core'`);
          await new M0285DevMmDialogueChoice1700000000285().up(source.createQueryRunner());
          expect(
            () =>
              new DevMmPollStore(source, { ...env, AWP_DEV_HERMES_MM_POLLING_ENABLED: undefined }),
          ).toThrow("DEV_MM_POLL_STORE_DENIED");
          const store = new DevMmPollStore(source, env);
          const results = await Promise.all([store.acquire(ownerA), store.acquire(ownerB)]);
          const lease = results.find((value) => value !== null)!;
          expect(results.filter(Boolean)).toHaveLength(1);
          await store.initialize(lease, anchor);
          await store.accept(lease, anchor, post, [{ postId: post, authorId: author }]);
          await expect(
            store.accept(lease, post, anchor, [{ postId: post, authorId: "d".repeat(26) }]),
          ).rejects.toThrow("DEV_MM_POLL_INPUT_CONFLICT");
          expect(await store.claim(lease)).toEqual({
            postId: post,
            authorId: author,
            dmState: "NOT_STARTED",
            threadState: "NOT_STARTED",
          });
          expect(await store.reserveDm(lease, post, true)).toBe(true);
          expect(await store.reserveDm(lease, post, true)).toBe(false);
          await source.query(
            "UPDATE dev_mm_poll_cursors SET lease_until=clock_timestamp()-interval '1 second' WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3",
            [devQaWorkspaceId, devQaProjectId, devMattermostChannelId],
          );
          const next = await store.acquire(lease.owner === ownerA ? ownerB : ownerA);
          expect(next).not.toBeNull();
          expect(BigInt(next!.fence)).toBeGreaterThan(BigInt(lease.fence));
          await expect(store.reserveDm(lease, post, true)).rejects.toThrow(
            "DEV_MM_POLL_LEASE_LOST",
          );
          expect(await store.claim(next!)).toEqual({
            postId: post,
            authorId: author,
            dmState: "IN_FLIGHT",
            threadState: "NOT_STARTED",
          });
          expect(await store.reserveDm(next!, post, true)).toBe(false);
          await source.query("UPDATE dev_mm_poll_inbox SET dm_state='UNKNOWN' WHERE post_id=$1", [
            post,
          ]);
          expect(await store.reserveDm(next!, post, true)).toBe(false);
          const secondPost = "e".repeat(26);
          await source.query(
            "INSERT INTO dev_mm_poll_inbox(workspace_id,project_id,channel_id,post_id,author_mm_user_id) VALUES($1,$2,$3,$4,$5)",
            [devQaWorkspaceId, devQaProjectId, devMattermostChannelId, secondPost, author],
          );
          expect((await store.claim(next!))?.postId).toBe(secondPost);
          expect(await store.reserveDm(next!, secondPost, true)).toBe(false);
          await source.query(
            "UPDATE dev_mm_poll_inbox SET dm_attempted_at=clock_timestamp()-interval '2 minutes' WHERE post_id=$1",
            [post],
          );
          expect(await store.reserveDm(next!, secondPost, false)).toBe(false);
          expect(await store.reserveDm(next!, secondPost, true)).toBe(true);
          expect(await store.reserveThread(next!, secondPost)).toBe(false);
          await store.recordDm(next!, secondPost, "SENT");
          expect(await store.reserveThread(next!, secondPost)).toBe(true);
          expect(await store.reserveThread(next!, secondPost)).toBe(false);
          await store.recordThread(next!, secondPost, "UNKNOWN");
          expect(await store.reserveThread(next!, secondPost)).toBe(false);
          await store.finish(next!, secondPost, "AMBIGUOUS");
          await store.finish(next!, post, "AMBIGUOUS");
          expect(await store.reserveDm(next!, post, true)).toBe(false);
          const thirdPost = "f".repeat(26);
          await source.query(
            "INSERT INTO dev_mm_poll_inbox(workspace_id,project_id,channel_id,post_id,author_mm_user_id) VALUES($1,$2,$3,$4,$5)",
            [devQaWorkspaceId, devQaProjectId, devMattermostChannelId, thirdPost, author],
          );
          expect((await store.claim(next!))?.postId).toBe(thirdPost);
          await store.defer(next!, thirdPost);
          expect((await store.claim(next!))?.postId).toBe(thirdPost);
          await store.finish(next!, thirdPost, "INPUT_UNAVAILABLE");
          await source.query(
            "UPDATE dev_mm_poll_inbox SET processing_state='FINISHED',processing_fence=NULL,created_at=clock_timestamp()-interval '8 days',updated_at=clock_timestamp()-interval '8 days' WHERE post_id=$1",
            [post],
          );
          expect(await store.cleanup(next!)).toBe(0);
          await source.query(
            "UPDATE dev_mm_poll_cursors SET anchor_post_id=$1 WHERE workspace_id=$2 AND project_id=$3 AND channel_id=$4",
            [anchor, devQaWorkspaceId, devQaProjectId, devMattermostChannelId],
          );
          expect(await store.cleanup(next!)).toBe(1);
          await store.stopMissingAnchor(next!);
          expect(await store.acquire(ownerA)).toBeNull();
        } finally {
          await source.destroy();
          await postgres.stop();
        }
      },
      120_000,
    );
  },
);
