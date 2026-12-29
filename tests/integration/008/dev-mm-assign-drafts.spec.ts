import { DataSource } from "typeorm";
import { describe, expect, it } from "vitest";

import { sha256 } from "../../../packages/platform-contracts/src/index.ts";
import { M0305DevMmAssignDrafts1700000000305 } from "../../../packages/platform-persistence-typeorm/src/migrations/core/0305-dev-mm-assign-drafts.ts";
import { startPostgres } from "../../../packages/platform-testkit/src/postgres.ts";
import {
  completeDevMmAssignInTransaction,
  failDevMmAssignInTransaction,
} from "../../../packages/runtime-composition/src/mattermost/dev-mm-assign-completion.ts";
import { DevMmAssignDraftStore } from "../../../packages/runtime-composition/src/mattermost/dev-mm-assign-draft-store.ts";
import { POSTGRES_TEST_IMAGES } from "../../testcontainers.config.ts";

describe.runIf(process.env.AWP_RUN_CONTAINER_TESTS === "true")(
  "assignment draft persistence",
  () => {
    it.each(POSTGRES_TEST_IMAGES)(
      "isolates authors and protects unresolved changes on %s",
      async (image) => {
        const postgres = await startPostgres(image);
        const source = new DataSource({ type: "postgres", url: postgres.url });
        try {
          await source.initialize();
          await source.query(`CREATE TABLE platform_schema_versions(namespace text PRIMARY KEY,version integer,applied_at timestamptz);
        INSERT INTO platform_schema_versions VALUES('core',300,clock_timestamp());
        CREATE TABLE identities(id uuid PRIMARY KEY);
        CREATE TABLE projects(workspace_id uuid NOT NULL,id uuid NOT NULL,PRIMARY KEY(workspace_id,id));`);
          const workspaceId = "11111111-1111-4111-8111-111111111111";
          const projectId = "22222222-2222-4222-8222-222222222222";
          const principalId = "33333333-3333-4333-8333-333333333333";
          const authorId = "a".repeat(26),
            channelId = "b".repeat(26),
            rootId = "c".repeat(26);
          await source.query("INSERT INTO identities VALUES($1)", [principalId]);
          await source.query("INSERT INTO projects VALUES($1,$2)", [workspaceId, projectId]);
          const runner = source.createQueryRunner();
          const migration = new M0305DevMmAssignDrafts1700000000305();
          await migration.up(runner);
          const scope = { workspaceId, projectId, principalId, authorId, channelId, rootId };
          const verify = { preview: async () => true, confirmation: async () => true };
          const store = new DevMmAssignDraftStore(source, scope, async () => true, verify);
          const other = new DevMmAssignDraftStore(
            source,
            { ...scope, authorId: "d".repeat(26) },
            async () => true,
            verify,
          );
          const snapshot = {
            issueKey: "RNDB2C-12",
            summary: "Example",
            previousAssignee: "old",
            nextPrincipalId: principalId,
            nextAssignee: "new",
          };
          const expiresAt = new Date(Date.now() + 60000);
          const first = await store.prepare({ sourcePostId: "e".repeat(26), snapshot, expiresAt });
          expect(
            await store.prepare({ sourcePostId: "e".repeat(26), snapshot, expiresAt }),
          ).toEqual({ id: first.id, replayed: true });
          expect(await other.preview(first.id)).toBeNull();
          const preview = await store.preview(first.id);
          expect(preview).not.toBeNull();
          expect(
            await store.presented({ id: first.id, postId: "f".repeat(26), preview: preview! }),
          ).toBe(true);
          expect(await store.findPresented(channelId, "f".repeat(26))).toEqual({
            id: first.id,
            preview,
          });
          expect(await other.findPresented(channelId, "f".repeat(26))).toBeNull();
          expect(
            await other.confirm({
              id: first.id,
              previewPostId: "f".repeat(26),
              preview: preview!,
              confirmationPostId: "g".repeat(26),
              enqueue: async () => {},
            }),
          ).toBe(false);
          await expect(
            store.confirm({
              id: first.id,
              previewPostId: "f".repeat(26),
              preview: preview!,
              confirmationPostId: "g".repeat(26),
              enqueue: async () => {
                throw new Error("queue failed");
              },
            }),
          ).rejects.toThrow("queue failed");
          expect(await store.findPresented(channelId, "f".repeat(26))).not.toBeNull();
          expect(
            await store.confirm({
              id: first.id,
              previewPostId: "f".repeat(26),
              preview: preview!,
              confirmationPostId: "g".repeat(26),
              enqueue: async (_manager, saved) => {
                expect(saved).toEqual(snapshot);
              },
            }),
          ).toBe(true);
          expect(await other.claim(first.id)).toBeNull();
          expect(await store.claim(first.id)).toEqual(snapshot);
          expect(await store.claim(first.id)).toBeNull();
          await expect(
            source.query("UPDATE dev_mm_assign_drafts SET next_assignee='other' WHERE id=$1", [
              first.id,
            ]),
          ).rejects.toThrow("DEV_MM_ASSIGN_DRAFT_TRANSITION_DENIED");
          const second = await other.prepare({ sourcePostId: "h".repeat(26), snapshot, expiresAt });
          const secondPreview = (await other.preview(second.id))!;
          await other.presented({ id: second.id, postId: "i".repeat(26), preview: secondPreview });
          await other.confirm({
            id: second.id,
            previewPostId: "i".repeat(26),
            preview: secondPreview,
            confirmationPostId: "j".repeat(26),
            enqueue: async () => {},
          });
          await expect(
            source.query("UPDATE dev_mm_assign_drafts SET state='DISPATCHING' WHERE id=$1", [
              second.id,
            ]),
          ).rejects.toThrow();
          const now = new Date();
          const command = {
            workspaceId,
            projectId,
            actor: { kind: "HUMAN", principalId },
            commandType: "mattermost.task.assign",
            status: "DISPATCHED",
            recoveryPolicy: "NONE_AMBIGUOUS",
            source: { mattermostAssignDraftId: first.id },
            payload: snapshot,
            payloadHash: sha256(snapshot),
            effectInvocationStartedAt: new Date(now.getTime() - 2000),
            executionLeaseExpiresAt: new Date(now.getTime() - 1000),
          };
          await expect(
            source.transaction(async (manager) => {
              await completeDevMmAssignInTransaction({
                manager,
                command: command as never,
                observedAssignee: "other",
              });
            }),
          ).rejects.toThrow("COMPLETION_INVALID");
          await source.transaction(async (manager) => {
            await failDevMmAssignInTransaction({
              manager,
              command: command as never,
              state: "AMBIGUOUS",
              now,
            });
          });
          await expect(
            source.transaction(async (manager) => {
              await completeDevMmAssignInTransaction({
                manager,
                command: command as never,
                observedAssignee: "new",
              });
            }),
          ).rejects.toThrow("COMPLETION_CONFLICT");
          await expect(
            source.query("UPDATE dev_mm_assign_drafts SET state='DISPATCHING' WHERE id=$1", [
              second.id,
            ]),
          ).rejects.toThrow();
          const thirdSnapshot = { ...snapshot, issueKey: "RNDB2C-13" };
          const third = await store.prepare({
            sourcePostId: "k".repeat(26),
            snapshot: thirdSnapshot,
            expiresAt,
          });
          const thirdPreview = (await store.preview(third.id))!;
          await store.presented({ id: third.id, postId: "l".repeat(26), preview: thirdPreview });
          await store.confirm({
            id: third.id,
            previewPostId: "l".repeat(26),
            preview: thirdPreview,
            confirmationPostId: "m".repeat(26),
            enqueue: async () => {},
          });
          expect(await store.claim(third.id)).toEqual(thirdSnapshot);
          const thirdCommand = {
            ...command,
            source: { mattermostAssignDraftId: third.id },
            payload: thirdSnapshot,
            payloadHash: sha256(thirdSnapshot),
          };
          await source.transaction(async (manager) => {
            await completeDevMmAssignInTransaction({
              manager,
              command: thirdCommand as never,
              observedAssignee: "new",
            });
          });
          expect(
            await source.query("SELECT state FROM dev_mm_assign_drafts WHERE id=$1", [third.id]),
          ).toEqual([{ state: "APPLIED" }]);
          await expect(
            source.transaction(async (manager) => {
              await completeDevMmAssignInTransaction({
                manager,
                command: thirdCommand as never,
                observedAssignee: "new",
              });
            }),
          ).rejects.toThrow("COMPLETION_CONFLICT");
          await runner.startTransaction();
          await expect(migration.down(runner)).rejects.toThrow(
            "DEV_MM_ASSIGN_ROLLBACK_REQUIRES_EXPLICIT_HANDLING",
          );
          await runner.rollbackTransaction();
          await runner.release();
        } finally {
          if (source.isInitialized) await source.destroy();
          await postgres.stop();
        }
      },
    );
  },
);
