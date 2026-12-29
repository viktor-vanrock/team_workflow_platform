import { randomUUID } from "node:crypto";

import { DataSource } from "typeorm";
import { describe, expect, it, vi } from "vitest";

import { M0275DevMmClarifications1700000000275 } from "../../../packages/platform-persistence-typeorm/src/migrations/core/0275-dev-mm-clarifications.ts";
import { M0280DevMmAssigneeOptions1700000000280 } from "../../../packages/platform-persistence-typeorm/src/migrations/core/0280-dev-mm-assignee-options.ts";
import { M0285DevMmDialogueChoice1700000000285 } from "../../../packages/platform-persistence-typeorm/src/migrations/core/0285-dev-mm-dialogue-choice.ts";
import { startPostgres } from "../../../packages/platform-testkit/src/postgres.ts";
import { devMattermostChannelId } from "../../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import {
  consumeDevMmClarification,
  createDevMmClarification,
} from "../../../packages/runtime-composition/src/mattermost/dev-mm-clarifications.ts";
import { consumeDevMmLiveClarification, createDevMmLiveClarification, isDevMmLiveClarificationPromptAllowed } from "../../../packages/runtime-composition/src/mattermost/dev-mm-live-clarifications.ts";
import { currentDevMmPollReadAuthority } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts";
import { DevMmPollStore } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-store.ts";
import {
  devQaProjectId,
  devQaWorkspaceId,
} from "../../../packages/runtime-composition/src/pilot/dev-qa-config.ts";
import { POSTGRES_TEST_IMAGES } from "../../testcontainers.config.ts";

vi.mock(
  "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts",
  () => ({ currentDevMmPollReadAuthority: vi.fn() }),
);

describe.runIf(process.env.AWP_RUN_CONTAINER_TESTS === "true")("dev MM clarification store", () => {
  it.each(POSTGRES_TEST_IMAGES)(
    "creates and consumes a verified option on %s",
    async (image) => {
      const postgres = await startPostgres(image);
      const source = new DataSource({ type: "postgres", url: postgres.url });
      try {
        await source.initialize();
        await source.query(`
          CREATE TABLE projects(workspace_id uuid NOT NULL,id uuid NOT NULL,PRIMARY KEY(workspace_id,id));
          CREATE TABLE identities(id uuid PRIMARY KEY);
          CREATE TABLE platform_schema_versions(namespace text PRIMARY KEY,version integer,applied_at timestamptz);
          CREATE TABLE external_principal_bindings(
            id uuid PRIMARY KEY,workspace_id uuid,connection_header_id text,external_principal_id text,
            provider_namespace text,external_principal_kind text,state text,revoked_at timestamptz,
            verified_at timestamptz,verification_evidence_hash text
          );
          CREATE TABLE work_items(workspace_id uuid,project_id uuid,id uuid,classification_key text);
          CREATE TABLE operational_projection_revisions(workspace_id uuid,project_id uuid,id uuid,authority_snapshot jsonb);
          CREATE TABLE operational_bindings(
            id uuid,workspace_id uuid,project_id uuid,work_item_id uuid,current_projection_revision_id uuid,
            connection_header_id text,external_entity_type text,adapter_family text
          );
          CREATE TABLE dev_mm_poll_cursors(
            workspace_id uuid,project_id uuid,channel_id text,lease_owner uuid,fence bigint,
            lease_until timestamptz,polling_state text
          );
          CREATE TABLE dev_mm_poll_inbox(
            workspace_id uuid,project_id uuid,channel_id text,post_id text,author_mm_user_id text,
            processing_state text,processing_fence bigint,dm_state text,updated_at timestamptz,
            dm_attempted_at timestamptz,thread_state text,result_code text
          );
          INSERT INTO platform_schema_versions VALUES('core',270,clock_timestamp());
        `);
        const runner = source.createQueryRunner();
        await runner.connect();
        try {
          await new M0275DevMmClarifications1700000000275().up(runner);
          await new M0280DevMmAssigneeOptions1700000000280().up(runner);
          await new M0285DevMmDialogueChoice1700000000285().up(runner);
        } finally {
          await runner.release();
        }
        const principalId = randomUUID();
        const bindingIds = [randomUUID(), randomUUID()];
        const authorId = "a".repeat(26);
        await source.query("INSERT INTO projects VALUES($1,$2)", [
          devQaWorkspaceId,
          devQaProjectId,
        ]);
        await source.query("INSERT INTO identities VALUES($1)", [principalId]);
        for (const [index, bindingId] of bindingIds.entries()) {
          const itemId = randomUUID();
          const projectionId = randomUUID();
          const login = `ivan${index}`;
          await source.query(
            `INSERT INTO external_principal_bindings VALUES($1,$2,'jira',$3,'jira.local','EXTERNAL_HUMAN',
             'VERIFIED',NULL,clock_timestamp(),$4)`,
            [bindingId, devQaWorkspaceId, login, `sha256:${"a".repeat(64)}`],
          );
          await source.query("INSERT INTO work_items VALUES($1,$2,$3,'INTERNAL')", [
            devQaWorkspaceId,
            devQaProjectId,
            itemId,
          ]);
          await source.query("INSERT INTO operational_projection_revisions VALUES($1,$2,$3,$4)", [
            devQaWorkspaceId,
            devQaProjectId,
            projectionId,
            { assignee: { externalPrincipalId: login } },
          ]);
          await source.query(
            "INSERT INTO operational_bindings VALUES($1,$2,$3,$4,$5,'jira','REQUEST','jira-dc-10-v2')",
            [randomUUID(), devQaWorkspaceId, devQaProjectId, itemId, projectionId],
          );
        }
        vi.mocked(currentDevMmPollReadAuthority).mockResolvedValue({
          state: "ALLOWED",
          principalId,
        });
        const clarificationId = await source.transaction((manager) =>
          createDevMmClarification(
            manager,
            {},
            {
              authorId,
              postId: "b".repeat(26),
              principalId,
              kind: "ASSIGNED_COUNT",
              candidateBindingIds: bindingIds,
            },
          ),
        );
        expect(clarificationId).toBeTruthy();
        expect(
          await source.query(
            "SELECT expires_at - created_at = interval '10 minutes' AS exact_ttl FROM dev_mm_clarifications WHERE id=$1",
            [clarificationId],
          ),
        ).toEqual([{ exact_ttl: true }]);
        const owner = randomUUID();
        const lease = { owner, fence: "1", initialized: true, anchorPostId: null };
        await source.query(
          "INSERT INTO dev_mm_poll_cursors VALUES($1,$2,$3,$4,1,clock_timestamp()+interval '1 minute','ACTIVE')",
          [devQaWorkspaceId, devQaProjectId, devMattermostChannelId, owner],
        );
        await source.query(
          "INSERT INTO dev_mm_poll_inbox(workspace_id,project_id,channel_id,post_id,author_mm_user_id,processing_state,processing_fence,dm_state,updated_at) VALUES($1,$2,$3,$4,$5,'PROCESSING',1,'IN_FLIGHT',clock_timestamp())",
          [devQaWorkspaceId, devQaProjectId, devMattermostChannelId, "b".repeat(26), authorId],
        );
        const store = new DevMmPollStore(source, {
          AWP_ENVIRONMENT: "NON_PROD",
          AWP_SUPERADMIN_ENVIRONMENT: "dev",
          AWP_DEV_MATTERMOST_ENABLED: "true",
          AWP_DEV_HERMES_MM_POLLING_ENABLED: "true",
        });
        const prompt = {
          postId: "b".repeat(26),
          authorId,
          principalId,
          clarificationId: clarificationId!,
          channelId: "c".repeat(26),
          promptPostId: "d".repeat(26),
        };
        await expect(
          store.recordClarificationDm(lease, { ...prompt, authorId: "e".repeat(26) }),
        ).rejects.toThrow("DEV_MM_POLL_STATE_CONFLICT");
        expect(await source.query("SELECT dm_state FROM dev_mm_poll_inbox")).toEqual([
          { dm_state: "IN_FLIGHT" },
        ]);
        await store.recordClarificationDm(lease, prompt);
        expect(await source.query("SELECT dm_state FROM dev_mm_poll_inbox")).toEqual([
          { dm_state: "SENT" },
        ]);
        const direct = { channelId: prompt.channelId, authorId, principalId, anchorPostId: prompt.promptPostId };
        expect(await store.registerDirectDelivery(lease, { ...direct, botPostId: prompt.promptPostId, sourcePostId: prompt.postId })).toBe(true);
        expect(await store.directChannelForAuthor(lease, direct.authorId, direct.principalId)).toEqual(direct);
        expect(await store.acceptDirectPage(lease, direct, "j".repeat(26), ["h".repeat(26), "i".repeat(26)])).toBe(true);
        await expect(store.acceptDirectPage(lease, direct, "k".repeat(26), [])).rejects.toThrow("DEV_MM_DIRECT_CURSOR_CONFLICT");
        expect(await store.registerDirectDelivery(lease, { ...direct, botPostId: prompt.promptPostId, sourcePostId: prompt.postId })).toBe(true);
        expect(await source.query("SELECT anchor_post_id FROM dev_mm_direct_channels")).toEqual([{ anchor_post_id: "j".repeat(26) }]);
        const claimed = await store.claimDirect(lease);
        expect(claimed).toMatchObject({ authorId, principalId, channelId: prompt.channelId, postId: "h".repeat(26) });
        expect(await store.reserveDirectDelivery(lease, claimed!)).toBe(true);
        expect(await store.reserveDirectDelivery(lease, claimed!)).toBe(false);
        await store.recoverDirectInbox(lease);
        expect(await source.query("SELECT post_id,processing_state,delivery_state FROM dev_mm_direct_inbox ORDER BY sequence_id")).toEqual([
          { post_id: "h".repeat(26), processing_state: "FINISHED", delivery_state: "UNKNOWN" },
          { post_id: "i".repeat(26), processing_state: "PENDING", delivery_state: "NOT_STARTED" },
        ]);
        const secondDirect = await store.claimDirect(lease);
        expect(secondDirect).toMatchObject({ postId: "i".repeat(26) });
        expect(await store.reserveDirectDelivery(lease, secondDirect!)).toBe(false);
        await source.query("UPDATE dev_mm_direct_inbox SET delivery_attempted_at=clock_timestamp()-interval '16 seconds' WHERE post_id=$1", ["h".repeat(26)]);
        expect(await store.reserveDirectDelivery(lease, secondDirect!)).toBe(true);
        await store.finishDirect(lease, secondDirect!, "SENT", { botPostId: "k".repeat(26), sourcePostId: secondDirect!.postId, sourceKind: "DIRECT" });
        expect(await store.resolveDirectOrigin(lease, direct, "k".repeat(26))).toEqual({ sourcePostId: secondDirect!.postId, sourceKind: "DIRECT" });
        expect(
          await source.query("SELECT dm_channel_id,prompt_post_id FROM dev_mm_clarifications"),
        ).toEqual([{ dm_channel_id: prompt.channelId, prompt_post_id: prompt.promptPostId }]);
        await expect(store.recordClarificationDm(lease, prompt)).rejects.toThrow(
          "DEV_MM_POLL_STATE_CONFLICT",
        );
        const selection = {
          authorId,
          principalId,
          clarificationId: clarificationId!,
          bindingId: bindingIds[0]!,
          channelId: prompt.channelId,
          promptPostId: prompt.promptPostId,
          replyPostId: "f".repeat(26),
        };
        const consume = () =>
          source.transaction((manager) => consumeDevMmClarification(manager, {}, selection));
        expect(await consume()).toEqual({
          kind: "ASSIGNED_COUNT",
          login: "ivan0",
          connectionId: "jira",
        });
        expect(await consume()).toBeNull();
        expect(
          await source.query("SELECT state FROM dev_mm_clarifications WHERE id=$1", [
            clarificationId,
          ]),
        ).toEqual([{ state: "PROCESSING" }]);
        const pending = await store.nextClarification(lease);
        expect(pending).toMatchObject({
          clarificationId,
          state: "PROCESSING",
          bindingId: bindingIds[0],
          replyPostId: selection.replyPostId,
        });
        const responseTarget = { ...selection, clarificationId: clarificationId! };
        expect(await store.reserveClarificationResponse(lease, responseTarget)).toBe(true);
        expect(await store.reserveClarificationResponse(lease, responseTarget)).toBe(false);
        await store.recoverClarifications(lease);
        expect(
          await source.query("SELECT state,response_state FROM dev_mm_clarifications WHERE id=$1", [
            clarificationId,
          ]),
        ).toEqual([{ state: "RESOLVED", response_state: "UNKNOWN" }]);
        expect(await store.nextClarification(lease)).toBeNull();
        await source.query("ALTER TABLE operational_bindings ADD COLUMN external_entity_id text");
        const connectionId = randomUUID();
        await source.query("UPDATE operational_bindings SET connection_header_id=$1,external_entity_id=id::text", [connectionId]);
        const bindings = await source.query("SELECT id::text FROM operational_bindings ORDER BY id") as { id: string }[];
        const candidates = bindings.map((row, index) => ({ bindingId: row.id, connectionId, login: `live${index}`, displayName: `Иван ${index}` }));
        const liveId = await source.transaction((manager) => createDevMmLiveClarification(manager, {}, {
          authorId, postId: "g".repeat(26), principalId, kind: "ASSIGNED_COUNT", candidates,
        }));
        expect(liveId).toBeTruthy();
        const readIdentity = vi.fn(async ({ externalEntityId }: { externalEntityId: string }) => {
          const candidate = candidates.find((entry) => entry.bindingId === externalEntityId);
          return candidate ? { login: candidate.login, displayName: candidate.displayName } : null;
        });
        expect(await isDevMmLiveClarificationPromptAllowed({ source, env: {}, clarificationId: liveId!, principalId, authorId, postId: "g".repeat(26), readIdentity })).toBe(true);
        await source.query("UPDATE dev_mm_clarifications SET dm_channel_id=$2,prompt_post_id=$3 WHERE id=$1", [liveId, prompt.channelId, prompt.promptPostId]);
        const liveSelection = { source, env: {}, clarificationId: liveId!, principalId, authorId, channelId: prompt.channelId,
          promptPostId: prompt.promptPostId, bindingId: candidates[0]!.bindingId, replyPostId: "h".repeat(26), readIdentity };
        expect(await consumeDevMmLiveClarification(liveSelection)).toMatchObject({ kind: "ASSIGNED_COUNT" });
        expect(await consumeDevMmLiveClarification(liveSelection)).toBeNull();
        expect(await store.nextClarification(lease)).toMatchObject({ clarificationId: liveId, live: true, state: "PROCESSING" });
        const liveResponse = { ...liveSelection, live: true as const };
        expect(await store.reserveClarificationResponse(lease, liveResponse)).toBe(true);
        expect(await store.clarificationResponseAllowed(lease, liveResponse, "answer")).toBe(true);
        expect(await store.clarificationResponseAllowed(lease, { ...liveResponse, live: undefined } as never, "answer")).toBe(false);
        await store.finishClarificationResponse(lease, liveId!, "SENT");
        const saved = await source.query("SELECT binding_id::text,connection_id::text,login_digest FROM dev_mm_dialogue_choices WHERE clarification_id=$1", [liveId]) as { binding_id: string; connection_id: string; login_digest: string }[];
        expect(saved).toEqual([{ binding_id: candidates[0]!.bindingId, connection_id: connectionId, login_digest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u) }]);
        expect(JSON.stringify(saved)).not.toContain(candidates[0]!.login);
        expect(await store.threadChoice(lease, "g".repeat(26), authorId, principalId)).toEqual({
          state: "SELECTED", choice: { bindingId: candidates[0]!.bindingId, connectionId, loginDigest: saved[0]!.login_digest },
        });
      } finally {
        await source.destroy();
        await postgres.stop();
      }
    },
    120_000,
  );
});
