import { DataSource } from "typeorm";
import { describe, expect, it } from "vitest";

import { sha256 } from "../../../packages/platform-contracts/src/index.ts";
import { M0295DevMmCreateDrafts1700000000295 } from "../../../packages/platform-persistence-typeorm/src/migrations/core/0295-dev-mm-create-drafts.ts";
import { startPostgres } from "../../../packages/platform-testkit/src/postgres.ts";
import { completeDevMmCreateInTransaction } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-completion.ts";
import { DevMmCreateDraftStore } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-draft-store.ts";
import { POSTGRES_TEST_IMAGES } from "../../testcontainers.config.ts";

describe.runIf(process.env.AWP_RUN_CONTAINER_TESTS === "true")("Mattermost create draft store", () => {
  it.each(POSTGRES_TEST_IMAGES)("preserves actor, preview and at-most-once dispatch on %s", async (image) => {
    const postgres = await startPostgres(image);
    const source = new DataSource({ type: "postgres", url: postgres.url });
    try {
      await source.initialize();
      await source.query(`CREATE TABLE platform_schema_versions(namespace text PRIMARY KEY,version integer,applied_at timestamptz);
        INSERT INTO platform_schema_versions VALUES('core',290,clock_timestamp());
        CREATE TABLE identities(id uuid PRIMARY KEY);
        CREATE TABLE projects(workspace_id uuid NOT NULL,id uuid NOT NULL,PRIMARY KEY(workspace_id,id));`);
      const scope = { workspaceId: "11111111-1111-4111-8111-111111111111", projectId: "22222222-2222-4222-8222-222222222222",
        principalId: "33333333-3333-4333-8333-333333333333", authorId: "a".repeat(26) };
      await source.query("INSERT INTO projects VALUES($1,$2)", [scope.workspaceId, scope.projectId]);
      await source.query("INSERT INTO identities VALUES($1)", [scope.principalId]);
      await new M0295DevMmCreateDrafts1700000000295().up(source.createQueryRunner());
      let allowed = true;
      let verified = true;
      let revokeOnVerification = false;
      const store = new DevMmCreateDraftStore(source, scope, async () => allowed,
        { preview: async () => verified, confirmation: async () => {
          if (revokeOnVerification) allowed = false;
          return verified;
        } });
      const input = { channelId: "b".repeat(26), sourcePostId: "c".repeat(26),
        draft: { summary: "Задача", priority: "1" }, expiresAt: new Date(Date.now() + 60000) };
      const draft = await store.prepare(input);
      expect((await store.prepare(input))).toEqual({ ...draft, replayed: true });
      await expect(store.prepare({ ...input, draft: { summary: "Изменено" } })).rejects.toThrow("DRAFT_CONFLICT");
      expect(await store.claim(draft.id)).toBeNull();
      const text = await store.preview(draft.id);
      expect(text).toContain("Задача");
      const preview = { draftId: draft.id, channelId: input.channelId, postId: "d".repeat(26), preview: text! };
      await expect(store.presented({ ...preview, preview: "Другая задача" })).rejects.toThrow("PREVIEW_MISMATCH");
      verified = false;
      await expect(store.presented(preview)).rejects.toThrow("PREVIEW_UNVERIFIED");
      verified = true;
      expect(await store.presented({ ...preview, channelId: "z".repeat(26) })).toBe(false);
      expect(await store.presented(preview)).toBe(true);
      const confirmation = { draftId: draft.id, channelId: input.channelId, previewPostId: "d".repeat(26),
        preview: text!, confirmationPostId: "e".repeat(26) };
      await source.query("CREATE TABLE enqueue_probe (id uuid PRIMARY KEY)");
      await expect(store.confirmAndEnqueue({ ...confirmation, enqueue: async (manager) => {
        await manager.query("INSERT INTO enqueue_probe(id) VALUES($1)", [draft.id]);
        throw new Error("enqueue failed");
      } })).rejects.toThrow("enqueue failed");
      expect(await source.query("SELECT id FROM enqueue_probe")).toEqual([]);
      expect(await source.query("SELECT state FROM dev_mm_create_drafts WHERE id=$1", [draft.id]))
        .toEqual([{ state: "PRESENTED" }]);
      expect(await store.confirm({ ...confirmation, preview: "Другая задача" })).toBe(false);
      allowed = false;
      await expect(store.confirm(confirmation)).rejects.toThrow("ACCESS_DENIED");
      allowed = true;
      verified = false;
      await expect(store.confirm(confirmation)).rejects.toThrow("CONFIRMATION_UNVERIFIED");
      verified = true;
      expect(await store.confirm(confirmation)).toBe(true);
      const otherActor = new DevMmCreateDraftStore(source, { ...scope, authorId: "f".repeat(26) },
        async () => true, { preview: async () => true, confirmation: async () => true });
      expect(await otherActor.claim(draft.id)).toBeNull();
      allowed = false;
      await expect(store.claim(draft.id)).rejects.toThrow("ACCESS_DENIED");
      allowed = true;
      verified = false;
      await expect(store.claim(draft.id)).rejects.toThrow("CONFIRMATION_UNVERIFIED");
      verified = true;
      revokeOnVerification = true;
      await expect(store.claim(draft.id)).rejects.toThrow("ACCESS_DENIED");
      revokeOnVerification = false;
      allowed = true;
      const reservations = await Promise.all([store.claim(draft.id), store.claim(draft.id)]);
      expect(reservations.filter(Boolean)).toEqual([input.draft]);
      expect(await store.finish(draft.id, { state: "AMBIGUOUS", issueKey: "TEST-1" })).toBe(true);
      expect(await store.claim(draft.id)).toBeNull();
      expect(await store.finish(draft.id, { state: "CREATED", issueKey: "TEST-1" })).toBe(false);
      expect(await source.query("SELECT state,jira_issue_key FROM dev_mm_create_drafts WHERE id=$1", [draft.id]))
        .toEqual([{ state: "AMBIGUOUS", jira_issue_key: "TEST-1" }]);

      const task = { projectKey: "TEST", fields: { summary: "Задача" } };
      const second = await store.prepare({ ...input, sourcePostId: "g".repeat(26), draft: task });
      const secondPreview = (await store.preview(second.id))!;
      expect(await store.presented({ draftId: second.id, channelId: input.channelId,
        postId: "h".repeat(26), preview: secondPreview })).toBe(true);
      expect(await store.confirm({ draftId: second.id, channelId: input.channelId, previewPostId: "h".repeat(26),
        preview: secondPreview, confirmationPostId: "i".repeat(26) })).toBe(true);
      expect(await store.claim(second.id)).toEqual(task);
      const command = { status: "DISPATCHED", commandType: "mattermost.task.create",
        source: { mattermostCreateDraftId: second.id }, actor: { kind: "HUMAN", principalId: scope.principalId },
        workspaceId: scope.workspaceId, projectId: scope.projectId, payload: task, payloadHash: sha256(task) };
      await expect(source.transaction(async (manager) => {
        await completeDevMmCreateInTransaction({ manager, command: command as never, issueKey: "TEST-2" });
        throw new Error("rollback");
      })).rejects.toThrow("rollback");
      expect(await source.query("SELECT state,jira_issue_key FROM dev_mm_create_drafts WHERE id=$1", [second.id]))
        .toEqual([{ state: "DISPATCHING", jira_issue_key: null }]);
      await source.transaction(async (manager) =>
        await completeDevMmCreateInTransaction({ manager, command: command as never, issueKey: "TEST-2" }));
      expect(await source.query("SELECT state,jira_issue_key FROM dev_mm_create_drafts WHERE id=$1", [second.id]))
        .toEqual([{ state: "CREATED", jira_issue_key: "TEST-2" }]);
      await expect(source.transaction(async (manager) =>
        await completeDevMmCreateInTransaction({ manager, command: command as never, issueKey: "TEST-2" })))
        .rejects.toThrow("COMPLETION_CONFLICT");
    } finally {
      await source.destroy();
      await postgres.stop();
    }
  });
});
