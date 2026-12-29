import { createHash } from "node:crypto";

import { DataSource } from "typeorm";
import { describe, expect, it, vi } from "vitest";

import { M0300DevMmCreateThreadSessions1700000000300 } from "../../../packages/platform-persistence-typeorm/src/migrations/core/0300-dev-mm-create-thread-sessions.ts";
import { startPostgres } from "../../../packages/platform-testkit/src/postgres.ts";
import { devMattermostChannelId } from "../../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import { DevMmPollStore } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-store.ts";
import { devQaProjectId, devQaWorkspaceId } from "../../../packages/runtime-composition/src/pilot/dev-qa-config.ts";
import { POSTGRES_TEST_IMAGES } from "../../testcontainers.config.ts";

const authority = vi.hoisted(() => vi.fn());
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts", () => ({
  currentDevMmPollCreateAuthority: authority,
}));

describe.runIf(process.env.AWP_RUN_CONTAINER_TESTS === "true")("group creation session storage", () => {
  it.each(POSTGRES_TEST_IMAGES)("isolates authors and expires session evidence on %s", async (image) => {
    const postgres = await startPostgres(image);
    const source = new DataSource({ type: "postgres", url: postgres.url });
    try {
      await source.initialize();
      await source.query(`CREATE TABLE platform_schema_versions(namespace text PRIMARY KEY,version integer,applied_at timestamptz);
        INSERT INTO platform_schema_versions VALUES('core',295,clock_timestamp());
        CREATE TABLE identities(id uuid PRIMARY KEY);
        CREATE TABLE projects(workspace_id uuid NOT NULL,id uuid NOT NULL,PRIMARY KEY(workspace_id,id));
        CREATE TABLE dev_mm_poll_cursors(workspace_id uuid,project_id uuid,channel_id text,lease_owner uuid,
          fence bigint,lease_until timestamptz,polling_state text);
        CREATE TABLE dev_mm_poll_inbox(workspace_id uuid,project_id uuid,channel_id text,post_id text,
          author_mm_user_id text,processing_state text,processing_fence bigint);`);
      const owner = "11111111-1111-4111-8111-111111111111", principalId = "22222222-2222-4222-8222-222222222222";
      const authorId = "a".repeat(26), other = "b".repeat(26), rootId = "c".repeat(26), sourcePostId = "d".repeat(26);
      const lease = { owner, fence: "1", initialized: true, anchorPostId: null };
      await source.query("INSERT INTO identities VALUES($1)", [principalId]);
      await source.query("INSERT INTO projects VALUES($1,$2)", [devQaWorkspaceId, devQaProjectId]);
      await source.query("INSERT INTO dev_mm_poll_cursors VALUES($1,$2,$3,$4,1,clock_timestamp()+interval '1 minute','ACTIVE')",
        [devQaWorkspaceId, devQaProjectId, devMattermostChannelId, owner]);
      await source.query("INSERT INTO dev_mm_poll_inbox VALUES($1,$2,$3,$4,$5,'PROCESSING',1)",
        [devQaWorkspaceId, devQaProjectId, devMattermostChannelId, sourcePostId, authorId]);
      const runner = source.createQueryRunner();
      const migration = new M0300DevMmCreateThreadSessions1700000000300();
      await migration.up(runner);
      authority.mockResolvedValue({ state: "ALLOWED", principalId });
      const store = new DevMmPollStore(source, { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev",
        AWP_DEV_MATTERMOST_ENABLED: "true", AWP_DEV_HERMES_MM_POLLING_ENABLED: "true" });
      const turn = { rootId, authorId, principalId, sourcePostId, sourceText: "создать задачу",
        botPostId: "e".repeat(26), botText: "Уточните название" };
      expect(await store.createThreadSession(lease, turn)).toBe(true);
      expect(await store.readCreateThreadSession(lease, rootId, other)).toBeNull();
      expect(await store.readCreateThreadSession(lease, rootId, authorId)).toMatchObject({ principalId,
        sourcePostId, sourceMessageDigest: createHash("sha256").update(turn.sourceText).digest("hex") });
      expect(await store.readCreateThreadTurn(lease, turn)).toEqual({ botPostId: turn.botPostId,
        botMessageDigest: createHash("sha256").update(turn.botText).digest("hex") });
      expect(await store.listCreateThreadTurns(lease, rootId, authorId, principalId)).toEqual([sourcePostId]);
      expect(await store.readCreateThreadTurn(lease, { ...turn, sourceText: "подмена" })).toBeNull();
      authority.mockResolvedValue({ state: "DENIED" });
      expect(await store.readCreateThreadSession(lease, rootId, authorId)).toBeNull();
      authority.mockResolvedValue({ state: "ALLOWED", principalId });
      await runner.startTransaction();
      await expect(migration.down(runner)).rejects.toThrow("ROLLBACK_ACTIVE_SESSIONS");
      await runner.rollbackTransaction();
      await source.query("UPDATE dev_mm_create_thread_sessions SET expires_at=clock_timestamp()-interval '1 second'");
      expect(await store.readCreateThreadSession(lease, rootId, authorId)).toBeNull();
      expect(await store.readCreateThreadTurn(lease, turn)).toBeNull();
      expect(await store.listCreateThreadTurns(lease, rootId, authorId, principalId)).toEqual([]);
      expect(await store.createThreadSession(lease, { ...turn, sourceText: "новая задача" })).toBe(true);
      expect(await store.readCreateThreadTurn(lease, turn)).toBeNull();
      await store.closeCreateThreadSession(lease, rootId, authorId, principalId);
      expect(await source.query("SELECT * FROM dev_mm_create_thread_turns")).toEqual([]);
      await runner.startTransaction();
      await migration.down(runner);
      await runner.commitTransaction();
      expect(await source.query("SELECT version FROM platform_schema_versions WHERE namespace='core'")).toEqual([{ version: 295 }]);
      await runner.release();
    } finally {
      if (source.isInitialized) await source.destroy();
      await postgres.stop();
    }
  });
});
