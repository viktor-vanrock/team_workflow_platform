import { DataSource } from "typeorm";
import { describe, expect, it } from "vitest";

import { M0295DevMmCreateDrafts1700000000295 } from "../../../packages/platform-persistence-typeorm/src/migrations/core/0295-dev-mm-create-drafts.ts";
import { startPostgres } from "../../../packages/platform-testkit/src/postgres.ts";
import { devMattermostBotUserId } from "../../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import { processDevMmCreateConfirmation } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-confirmation-flow.ts";
import { DevMmCreateDraftStore } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-draft-store.ts";
import { verifyDevMmCreateThreadConfirmation, verifyDevMmCreateThreadPreview } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-thread-confirmation.ts";
import { POSTGRES_TEST_IMAGES } from "../../testcontainers.config.ts";

describe.runIf(process.env.AWP_RUN_CONTAINER_TESTS === "true")("group task confirmation", () => {
  it.each(POSTGRES_TEST_IMAGES)("isolates two authors in one thread on %s", async (image) => {
    const postgres = await startPostgres(image);
    const source = new DataSource({ type: "postgres", url: postgres.url });
    try {
      await source.initialize();
      await source.query(`CREATE TABLE platform_schema_versions(namespace text PRIMARY KEY,version integer,applied_at timestamptz);
        INSERT INTO platform_schema_versions VALUES('core',290,clock_timestamp());
        CREATE TABLE identities(id uuid PRIMARY KEY);
        CREATE TABLE projects(workspace_id uuid NOT NULL,id uuid NOT NULL,PRIMARY KEY(workspace_id,id));`);
      const workspaceId = "11111111-1111-4111-8111-111111111111";
      const projectId = "22222222-2222-4222-8222-222222222222";
      const principals = ["33333333-3333-4333-8333-333333333333", "44444444-4444-4444-8444-444444444444"];
      await source.query("INSERT INTO projects VALUES($1,$2)", [workspaceId, projectId]);
      for (const principal of principals) await source.query("INSERT INTO identities VALUES($1)", [principal]);
      await new M0295DevMmCreateDrafts1700000000295().up(source.createQueryRunner());
      await source.query("CREATE TABLE enqueue_probe(id uuid PRIMARY KEY)");
      const channelId = "a".repeat(26), rootId = "b".repeat(26), authors = ["c".repeat(26), "d".repeat(26)];
      type Post = { id: string; user_id: string; channel_id: string; root_id: string; type: string;
        message: string; edit_at: number; delete_at: number };
      const posts: Post[] = [];
      const add = (id: string, author: string, message: string) => posts.unshift({ id, user_id: author,
        channel_id: channelId, root_id: rootId, type: "", message, edit_at: 0, delete_at: 0 });
      const fetchPage = async () => ({ order: posts.map((post) => post.id),
        posts: Object.fromEntries(posts.map((post) => [post.id, post])) });
      const allowed = [true, true];
      const stores = authors.map((authorId, index) => new DevMmCreateDraftStore(source,
        { workspaceId, projectId, authorId, principalId: principals[index]! }, async () => allowed[index]!, {
          preview: async (_scope, proof) => await verifyDevMmCreateThreadPreview({ ...proof, rootId, fetchPage }),
          confirmation: async (scope, proof) => await verifyDevMmCreateThreadConfirmation({ ...proof, rootId,
            authorId: scope.authorId, fetchPage, interpret: async ({ reply }) => reply.includes("да") ? "CONFIRM" : "OTHER" }),
        }));
      const previews = ["e".repeat(26), "f".repeat(26)];
      const drafts: string[] = [];
      for (let index = 0; index < 2; index++) {
        const store = stores[index]!;
        const draft = await store.prepare({ channelId, sourcePostId: ["g".repeat(26), "h".repeat(26)][index]!,
          draft: { summary: `Task ${index}` }, expiresAt: new Date(Date.now() + 600000) });
        drafts.push(draft.id);
        const text = (await store.preview(draft.id))!;
        add(previews[index]!, devMattermostBotUserId, text);
        expect(await store.presented({ draftId: draft.id, channelId, postId: previews[index]!, preview: text })).toBe(true);
      }
      const enqueue = async (manager: Parameters<Parameters<DevMmCreateDraftStore["confirmAndEnqueue"]>[0]["enqueue"]>[0],
        _draft: Record<string, unknown>, draftId: string) => { await manager.query("INSERT INTO enqueue_probe VALUES($1)", [draftId]); };
      const confirm = async (index: number, postId: string) => await processDevMmCreateConfirmation({ channelId,
        threadRootId: rootId, authorId: authors[index]!, postId, fetchPage, store: stores[index]!, enqueue });
      const wrongReply = "i".repeat(26);
      add(wrongReply, authors[1]!, "да");
      expect((await confirm(0, wrongReply)).state).toBe("NO_PREVIEW");
      expect(await source.query("SELECT id FROM enqueue_probe")).toEqual([]);
      const firstReply = "j".repeat(26);
      add(firstReply, authors[0]!, "да, создай задачу");
      expect((await confirm(0, firstReply)).state).toBe("QUEUED");
      expect((await confirm(0, firstReply)).state).toBe("NO_PREVIEW");
      allowed[1] = false;
      await expect(confirm(1, wrongReply)).rejects.toThrow("ACCESS_DENIED");
      allowed[1] = true;
      expect((await confirm(1, wrongReply)).state).toBe("QUEUED");
      expect(await source.query("SELECT id FROM enqueue_probe ORDER BY id")).toEqual(drafts.sort().map((id) => ({ id })));
    } finally {
      if (source.isInitialized) await source.destroy();
      await postgres.stop();
    }
  });
});
