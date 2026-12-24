import { DataSource } from "typeorm";
import { describe, expect, it, vi } from "vitest";

import { M0260DevMmPoll1700000000260 } from "../../../packages/platform-persistence-typeorm/src/migrations/core/0260-dev-mm-poll.ts";
import { startPostgres } from "../../../packages/platform-testkit/src/postgres.ts";
import {
  devMattermostBotUserId,
  devMattermostChannelId,
} from "../../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import { createDevMmPollLoop } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-loop.ts";
import { DevMmPollStore } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-store.ts";
import {
  devQaProjectId,
  devQaWorkspaceId,
} from "../../../packages/runtime-composition/src/pilot/dev-qa-config.ts";
import { POSTGRES_TEST_IMAGES } from "../../testcontainers.config.ts";

vi.mock(
  "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-requests.ts",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-requests.ts")
    >()),
    answerDevMmPollRequest: async () => ({ state: "ANSWER", text: "safe answer" }),
  }),
);

const env = {
  AWP_ENVIRONMENT: "NON_PROD",
  AWP_SUPERADMIN_ENVIRONMENT: "dev",
  AWP_DEV_MATTERMOST_ENABLED: "true",
  AWP_DEV_HERMES_MM_POLLING_ENABLED: "true",
};
const anchor = "a".repeat(26);
const postId = "b".repeat(26);
const author = "c".repeat(26);
const dm = "d".repeat(26);

describe.runIf(process.env.AWP_RUN_CONTAINER_TESTS === "true")("polling with two workers", () => {
  it.each(POSTGRES_TEST_IMAGES)(
    "does not repeat a public reply after restart on %s",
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
        await source.query("CREATE TABLE dev_mm_direct_inbox(workspace_id uuid,project_id uuid,author_mm_user_id text,delivery_attempted_at timestamptz)");
        const store = new DevMmPollStore(source, env);
        const lease = (await store.acquire("11111111-1111-4111-8111-111111111111"))!;
        await source.query(
          "INSERT INTO dev_mm_poll_inbox(workspace_id,project_id,channel_id,post_id,author_mm_user_id) VALUES($1,$2,$3,$4,$5)",
          [devQaWorkspaceId, devQaProjectId, devMattermostChannelId, postId, author],
        );
        await store.claim(lease);
        expect(await store.reservePublic(lease, postId)).toBe(true);
        expect(await store.reservePublic(lease, postId)).toBe(false);
        await source.query(
          "UPDATE dev_mm_poll_cursors SET lease_until=clock_timestamp()-interval '1 second'",
        );
        const restarted = (await store.acquire("22222222-2222-4222-8222-222222222222"))!;
        expect(await store.claim(restarted)).toMatchObject({
          dmState: "SKIPPED",
          threadState: "IN_FLIGHT",
        });
        await store.finish(restarted, postId, "AMBIGUOUS");
        expect(
          await source.query(
            "SELECT dm_state,thread_state,result_code FROM dev_mm_poll_inbox WHERE post_id=$1",
            [postId],
          ),
        ).toEqual([{ dm_state: "SKIPPED", thread_state: "UNKNOWN", result_code: "AMBIGUOUS" }]);
        const nextPost = "e".repeat(26);
        await source.query(
          "INSERT INTO dev_mm_poll_inbox(workspace_id,project_id,channel_id,post_id,author_mm_user_id) VALUES($1,$2,$3,$4,$5)",
          [devQaWorkspaceId, devQaProjectId, devMattermostChannelId, nextPost, author],
        );
        await store.claim(restarted);
        expect(await store.reservePublic(restarted, nextPost)).toBe(false);
        await source.query(
          "UPDATE dev_mm_poll_inbox SET updated_at=clock_timestamp()-interval '16 seconds' WHERE post_id=$1",
          [postId],
        );
        expect(await store.reservePublic(restarted, nextPost)).toBe(true);
        await store.recordThread(restarted, nextPost, "SENT");
        await store.finish(restarted, nextPost, "DELIVERED");
        expect(
          await source.query(
            "SELECT dm_state,thread_state,result_code FROM dev_mm_poll_inbox WHERE post_id=$1",
            [nextPost],
          ),
        ).toEqual([{ dm_state: "SKIPPED", thread_state: "SENT", result_code: "DELIVERED" }]);
        await source.query("CREATE TABLE dev_mm_clarifications(id uuid,workspace_id uuid,project_id uuid,author_mm_user_id text,source_post_id text,principal_id uuid,selected_binding_id uuid,state text,response_state text); CREATE TABLE dev_mm_dialogue_choices(clarification_id uuid,workspace_id uuid,project_id uuid,author_mm_user_id text,source_post_id text,principal_id uuid,binding_id uuid,created_at timestamptz)");
        expect(await store.hasDeliveredThreadRoot(restarted, nextPost, author)).toBe(false);
        await source.query("UPDATE dev_mm_poll_inbox SET dm_state='SENT',dm_attempted_at=clock_timestamp() WHERE post_id=$1", [nextPost]);
        expect(await store.hasDeliveredThreadRoot(restarted, nextPost, author)).toBe(true);
        expect(await store.hasDeliveredThreadRoot(restarted, nextPost, "f".repeat(26))).toBe(false);
        expect(await store.hasDeliveredThreadRoot(restarted, postId, author)).toBe(false);
        await source.query("INSERT INTO dev_mm_clarifications(workspace_id,project_id,author_mm_user_id,source_post_id) VALUES($1,$2,$3,$4)", [devQaWorkspaceId, devQaProjectId, author, nextPost]);
        expect(await store.hasDeliveredThreadRoot(restarted, nextPost, author)).toBe(false);
      } finally {
        await source.destroy();
        await postgres.stop();
      }
    },
    120_000,
  );
  it.each(
    POSTGRES_TEST_IMAGES.flatMap((image) =>
      ["DIRECT", "POST", "RATE_429"].map((timeout) => ({ image, timeout })),
    ),
  )(
    "never retries an ambiguous $timeout after restart on $image",
    async ({ image, timeout }) => {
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
        await source.query("CREATE TABLE dev_mm_direct_inbox(workspace_id uuid,project_id uuid,author_mm_user_id text,delivery_attempted_at timestamptz)");
        const makePost = (id: string) => ({
          id,
          user_id: author,
          channel_id: devMattermostChannelId,
          type: "",
          message: "@awp-bot мои запросы",
          delete_at: 0,
        });
        let posts = [makePost(anchor)];
        const get = vi.fn(async (path: string) =>
          path === "/api/v4/users/me"
            ? Response.json({ id: devMattermostBotUserId })
            : Response.json({
                order: posts.map((entry) => entry.id),
                posts: Object.fromEntries(posts.map((entry) => [entry.id, entry])),
              }),
        );
        const send = vi.fn(async (path: string) => {
          if (timeout === "RATE_429")
            return new Response(null, { status: 429, headers: { "retry-after": "60" } });
          if (
            (timeout === "DIRECT" && path.endsWith("/direct")) ||
            (timeout === "POST" && path.endsWith("/posts"))
          )
            throw new DOMException("private", "TimeoutError");
          return Response.json({ id: dm, type: "D" });
        });
        const authorization = {
          authorizeGet: () => true,
          delivery: () => ({
            claim: () => {},
            acceptDirectChannel: () => {},
            confirmDm: () => {},
            close: () => {},
          }),
        } as never;
        const worker = () => createDevMmPollLoop({ source, env, authorization, get, post: send });
        const expireLease = async () =>
          source.query(
            "UPDATE dev_mm_poll_cursors SET lease_until=clock_timestamp()-interval '1 second'",
          );
        await worker().run();
        expect(send).not.toHaveBeenCalled();
        await source.query(
          "INSERT INTO dev_mm_poll_inbox(workspace_id,project_id,channel_id,post_id,author_mm_user_id,processing_state,processing_fence) SELECT workspace_id,project_id,channel_id,$1,$2,'PROCESSING',fence FROM dev_mm_poll_cursors",
          [postId, author],
        );
        await expireLease();
        posts = [makePost(postId), makePost(anchor)];
        await Promise.all([worker().run(), worker().run()]);
        expect(send).toHaveBeenCalledTimes(timeout === "POST" ? 2 : 1);
        expect(
          await source.query("SELECT dm_state FROM dev_mm_poll_inbox WHERE post_id=$1", [postId]),
        ).toEqual([{ dm_state: "UNKNOWN" }]);
        await source.query(
          "UPDATE dev_mm_poll_inbox SET processing_state='PROCESSING',processing_fence=(SELECT fence FROM dev_mm_poll_cursors LIMIT 1),dm_state='IN_FLIGHT',result_code=NULL WHERE post_id=$1",
          [postId],
        );
        await expireLease();
        await worker().run();
        expect(send).toHaveBeenCalledTimes(timeout === "POST" ? 2 : 1);
        expect(
          await source.query("SELECT dm_state FROM dev_mm_poll_inbox WHERE post_id=$1", [postId]),
        ).toEqual([{ dm_state: "UNKNOWN" }]);
        const deletedPost = "e".repeat(26);
        await source.query(
          "INSERT INTO dev_mm_poll_inbox(workspace_id,project_id,channel_id,post_id,author_mm_user_id) SELECT workspace_id,project_id,channel_id,$1,$2 FROM dev_mm_poll_cursors",
          [deletedPost, author],
        );
        await expireLease();
        await worker().run();
        expect(
          await source.query("SELECT processing_state FROM dev_mm_poll_inbox WHERE post_id=$1", [
            deletedPost,
          ]),
        ).toEqual([{ processing_state: "INPUT_UNAVAILABLE" }]);
        expect(send).toHaveBeenCalledTimes(timeout === "POST" ? 2 : 1);
        await expireLease();
        posts = [];
        await worker().run();
        expect(await source.query("SELECT polling_state FROM dev_mm_poll_cursors")).toEqual([
          { polling_state: "STOPPED_ANCHOR_MISSING" },
        ]);
      } finally {
        await source.destroy();
        await postgres.stop();
      }
    },
    120_000,
  );
});
