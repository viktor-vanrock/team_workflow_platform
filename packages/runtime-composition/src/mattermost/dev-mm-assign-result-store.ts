import { createHash } from "node:crypto";

import type { DataSource, EntityManager } from "typeorm";

import { devQaProjectId, devQaWorkspaceId } from "../pilot/dev-qa-config.ts";
import { devMattermostChannelId } from "./dev-mattermost-policy.ts";
import { devMmPollBoundRateSeconds, devMmPollingEnabled } from "./dev-mm-poll-policy.ts";
import { currentDevMmPollAssignAuthority } from "./dev-mm-poll-read-authority.ts";
import type { DevMmPollLease } from "./dev-mm-poll-store.ts";

const mmId = /^[a-z0-9]{26}$/u;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;
const issueKey = /^RNDB2C-[1-9][0-9]{0,15}$/u;

export type DevMmAssignResult = Readonly<{
  id: string;
  authorId: string;
  principalId: string;
  channelId: string;
  rootId: string;
  sourcePostId: string;
  state: "APPLIED" | "NOT_SENT" | "AMBIGUOUS";
  issueKey: string;
}>;

export class DevMmAssignResultStore {
  constructor(
    private readonly source: DataSource,
    private readonly env: Readonly<Record<string, string | undefined>>,
  ) {
    if (!devMmPollingEnabled(env)) throw new Error("DEV_MM_POLL_STORE_DENIED");
  }

  private async assertLease(manager: EntityManager, lease: DevMmPollLease) {
    if (!devMmPollingEnabled(this.env)) throw new Error("DEV_MM_POLL_STORE_DENIED");
    const rows = (await manager.query(
      `SELECT 1 FROM dev_mm_poll_cursors WHERE workspace_id=$1 AND project_id=$2
      AND channel_id=$3 AND lease_owner=$4 AND fence=$5 AND lease_until>clock_timestamp()
      AND polling_state='ACTIVE' FOR UPDATE`,
      [devQaWorkspaceId, devQaProjectId, devMattermostChannelId, lease.owner, lease.fence],
    )) as unknown[];
    if (rows.length !== 1) throw new Error("DEV_MM_POLL_LEASE_LOST");
  }

  async next(lease: DevMmPollLease, after: string | null): Promise<DevMmAssignResult | null> {
    if (after !== null && !uuid.test(after)) throw new Error("DEV_MM_ASSIGN_RESULT_INVALID");
    return await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const rows = (await manager.query(
        `SELECT id,author_mm_user_id,principal_id,channel_id,root_post_id,source_post_id,state,issue_key
        FROM dev_mm_assign_drafts d WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3
          AND state IN ('APPLIED','NOT_SENT','AMBIGUOUS') AND ($4::uuid IS NULL OR id>$4::uuid)
          AND NOT EXISTS (SELECT 1 FROM consumer_inbox i WHERE i.consumer_key='dev-mm-assign-result-v1'
            AND i.message_id=d.id::text || ':' || d.state) ORDER BY id LIMIT 1`,
        [devQaWorkspaceId, devQaProjectId, devMattermostChannelId, after],
      )) as {
        id: string;
        author_mm_user_id: string;
        principal_id: string;
        channel_id: string;
        root_post_id: string;
        source_post_id: string;
        state: DevMmAssignResult["state"];
        issue_key: string;
      }[];
      const row = rows[0];
      return row
        ? {
            id: row.id,
            authorId: row.author_mm_user_id,
            principalId: row.principal_id,
            channelId: row.channel_id,
            rootId: row.root_post_id,
            sourcePostId: row.source_post_id,
            state: row.state,
            issueKey: row.issue_key,
          }
        : null;
    });
  }

  async check(
    lease: DevMmPollLease,
    result: DevMmAssignResult,
    reserve: boolean,
  ): Promise<boolean> {
    if (
      !uuid.test(result.id) ||
      !uuid.test(result.principalId) ||
      !mmId.test(result.authorId) ||
      result.channelId !== devMattermostChannelId ||
      !mmId.test(result.rootId) ||
      !mmId.test(result.sourcePostId) ||
      !["APPLIED", "NOT_SENT", "AMBIGUOUS"].includes(result.state) ||
      !issueKey.test(result.issueKey)
    )
      throw new Error("DEV_MM_ASSIGN_RESULT_INVALID");
    return await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const authority = await currentDevMmPollAssignAuthority(manager, this.env, result.authorId, [
        "INTERNAL",
      ]);
      if (authority.state !== "ALLOWED" || authority.principalId !== result.principalId)
        return false;
      const rows = (await manager.query(
        `SELECT id FROM dev_mm_assign_drafts WHERE id=$1 AND workspace_id=$2
        AND project_id=$3 AND author_mm_user_id=$4 AND principal_id=$5 AND channel_id=$6 AND root_post_id=$7
        AND source_post_id=$8 AND state=$9 AND issue_key=$10 FOR SHARE`,
        [
          result.id,
          devQaWorkspaceId,
          devQaProjectId,
          result.authorId,
          result.principalId,
          result.channelId,
          result.rootId,
          result.sourcePostId,
          result.state,
          result.issueKey,
        ],
      )) as unknown[];
      if (rows.length !== 1) return false;
      const messageId = `${result.id}:${result.state}`;
      const recent = (await manager.query(
        `SELECT EXISTS (
        SELECT 1 FROM dev_mm_poll_inbox WHERE workspace_id=$1 AND project_id=$2 AND author_mm_user_id=$3
          AND dm_attempted_at>clock_timestamp()-($4::integer * interval '1 second')
        UNION ALL SELECT 1 FROM dev_mm_direct_inbox WHERE workspace_id=$1 AND project_id=$2 AND author_mm_user_id=$3
          AND delivery_attempted_at>clock_timestamp()-($4::integer * interval '1 second')
        UNION ALL SELECT 1 FROM consumer_inbox i JOIN dev_mm_assign_drafts d
          ON i.message_id IN (d.id::text || ':APPLIED',d.id::text || ':NOT_SENT',d.id::text || ':AMBIGUOUS')
          WHERE i.consumer_key='dev-mm-assign-result-v1' AND i.message_id<>$5 AND d.workspace_id=$1
            AND d.project_id=$2 AND d.author_mm_user_id=$3
            AND i.processed_at>clock_timestamp()-($4::integer * interval '1 second')
        UNION ALL SELECT 1 FROM consumer_inbox i JOIN dev_mm_create_drafts d
          ON i.message_id IN (d.id::text || ':CREATED',d.id::text || ':NOT_SENT',d.id::text || ':AMBIGUOUS')
          WHERE i.consumer_key='dev-mm-create-result-v1' AND d.workspace_id=$1 AND d.project_id=$2
            AND d.author_mm_user_id=$3 AND i.processed_at>clock_timestamp()-($4::integer * interval '1 second')
      ) AS busy`,
        [devQaWorkspaceId, devQaProjectId, result.authorId, devMmPollBoundRateSeconds, messageId],
      )) as { busy: boolean }[];
      if (recent.length !== 1 || recent[0]?.busy !== false) return false;
      if (!reserve) return true;
      const inserted = (await manager.query(
        `INSERT INTO consumer_inbox(consumer_key,message_id,message_hash,processed_at)
        VALUES('dev-mm-assign-result-v1',$1,$2,clock_timestamp()) ON CONFLICT DO NOTHING RETURNING message_id`,
        [messageId, createHash("sha256").update(messageId).digest("hex")],
      )) as unknown;
      const returned =
        Array.isArray(inserted) && Array.isArray(inserted[0]) ? inserted[0] : inserted;
      return Array.isArray(returned) && returned.length === 1;
    });
  }
}
