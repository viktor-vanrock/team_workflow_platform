import { createHash } from "node:crypto";

import type { DataSource, EntityManager } from "typeorm";

import { devQaProjectId, devQaWorkspaceId } from "../pilot/dev-qa-config.ts";
import { devMattermostChannelId } from "./dev-mattermost-policy.ts";
import type { DevMmAgentReadEvidence } from "./dev-mm-agent-bridge.ts";
import { type DevMmDialogueChoice, devMmDialogueLoginDigest } from "./dev-mm-dialogue-choice.ts";
import { isDevMmDirectChannelActive } from "./dev-mm-direct-authority.ts";
import { resolveDevMmLiveClarificationChoice } from "./dev-mm-live-clarifications.ts";
import { devMmPollBoundRateSeconds, devMmPollingEnabled } from "./dev-mm-poll-policy.ts";
import { currentDevMmPollCreateAuthority, currentDevMmPollReadAuthority } from "./dev-mm-poll-read-authority.ts";
import { answerDevMmPollRequest } from "./dev-mm-poll-requests.ts";

const scope = [devQaWorkspaceId, devQaProjectId, devMattermostChannelId] as const;
const mmId = /^[a-z0-9]{26}$/u;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;
const returned = <Row>(value: unknown): Row[] =>
  (Array.isArray(value) && Array.isArray(value[0]) ? value[0] : value) as Row[];

export interface DevMmPollLease {
  readonly owner: string;
  readonly fence: string;
  readonly initialized: boolean;
  readonly anchorPostId: string | null;
}

export interface DevMmPollClarification {
  readonly clarificationId: string;
  readonly principalId: string;
  readonly authorId: string;
  readonly channelId: string;
  readonly promptPostId: string;
  readonly candidateBindingIds: string[];
  readonly kind: "ASSIGNED_COUNT" | "ASSIGNED_LIST";
  readonly state: "PENDING" | "PROCESSING";
  readonly bindingId: string | null;
  readonly replyPostId: string | null;
  readonly live?: true;
}

export interface DevMmDirectChannel {
  readonly channelId: string;
  readonly authorId: string;
  readonly principalId: string;
  readonly anchorPostId: string;
}
export type DevMmDirectOrigin = { sourcePostId: string; sourceKind: "PUBLIC" | "DIRECT" };
export type DevMmAgentEvidence = { answer: string; reads: readonly DevMmAgentReadEvidence[] };
export type DevMmCreateResult = { id: string; authorId: string; principalId: string; channelId: string;
  sourcePostId?: string;
  state: "CREATED" | "NOT_SENT" | "AMBIGUOUS"; issueKey: string | null };

const answerDigest = (answer: string) => createHash("sha256").update(answer).digest("hex");

export class DevMmPollStore {
  constructor(
    private readonly source: DataSource,
    private readonly env: Readonly<Record<string, string | undefined>>,
  ) {
    this.assertEnabled();
  }

  private assertEnabled(): void {
    if (!devMmPollingEnabled(this.env)) throw new Error("DEV_MM_POLL_STORE_DENIED");
  }

  async directChannelForAuthor(lease: DevMmPollLease, authorId: string, principalId: string): Promise<DevMmDirectChannel | null> {
    if (!mmId.test(authorId) || !uuid.test(principalId)) throw new Error("DEV_MM_DIRECT_INPUT_INVALID");
    return await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const authority = await currentDevMmPollReadAuthority(manager, this.env, authorId);
      if (authority.state !== "ALLOWED" || authority.principalId !== principalId) return null;
      const rows = await manager.query(
        `SELECT channel_id,anchor_post_id FROM dev_mm_direct_channels
         WHERE workspace_id=$1 AND project_id=$2 AND author_mm_user_id=$3 AND principal_id=$4
           AND polling_state='ACTIVE' FOR SHARE`,
        [devQaWorkspaceId, devQaProjectId, authorId, principalId],
      ) as { channel_id: string; anchor_post_id: string }[];
      const row = rows[0];
      return rows.length === 1 && row && mmId.test(row.channel_id) && mmId.test(row.anchor_post_id)
        ? { authorId, principalId, channelId: row.channel_id, anchorPostId: row.anchor_post_id } : null;
    });
  }

  private async assertLease(manager: EntityManager, lease: DevMmPollLease): Promise<void> {
    this.assertEnabled();
    const rows = (await manager.query(
      "SELECT 1 FROM dev_mm_poll_cursors WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3 AND lease_owner=$4 AND fence=$5 AND lease_until>clock_timestamp() AND polling_state='ACTIVE' FOR UPDATE",
      [...scope, lease.owner, lease.fence],
    )) as unknown[];
    if (rows.length !== 1) throw new Error("DEV_MM_POLL_LEASE_LOST");
  }

  async createThreadSession(lease: DevMmPollLease, input: { rootId: string; authorId: string; principalId: string;
    sourcePostId: string; sourceText: string; botPostId: string; botText: string }): Promise<boolean> {
    if (![input.rootId, input.authorId, input.sourcePostId, input.botPostId].every((value) => mmId.test(value)) ||
      !uuid.test(input.principalId) || !input.sourceText.trim() || input.sourceText.length > 4000 || !input.botText.trim() || input.botText.length > 4000)
      throw new Error("DEV_MM_CREATE_THREAD_SESSION_INVALID");
    return await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const authority = await currentDevMmPollCreateAuthority(manager, this.env, input.authorId, ["INTERNAL"]);
      if (authority.state !== "ALLOWED" || authority.principalId !== input.principalId) return false;
      const source = await manager.query(`SELECT 1 FROM dev_mm_poll_inbox WHERE workspace_id=$1 AND project_id=$2
        AND channel_id=$3 AND post_id=$4 AND author_mm_user_id=$5 AND processing_state='PROCESSING'
        AND processing_fence=$6 FOR SHARE`, [...scope, input.sourcePostId, input.authorId, lease.fence]) as unknown[];
      if (source.length !== 1) return false;
      await manager.query(`DELETE FROM dev_mm_create_thread_sessions WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3
        AND root_post_id=$4 AND author_mm_user_id=$5 AND (expires_at<=clock_timestamp() OR principal_id<>$6)`,
      [...scope, input.rootId, input.authorId, input.principalId]);
      await manager.query(`INSERT INTO dev_mm_create_thread_sessions(workspace_id,project_id,channel_id,root_post_id,
        author_mm_user_id,principal_id,source_post_id,source_message_digest,bot_post_id,bot_message_digest,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,clock_timestamp()+interval '10 minutes')
        ON CONFLICT(workspace_id,project_id,channel_id,root_post_id,author_mm_user_id) DO UPDATE SET
          principal_id=EXCLUDED.principal_id,source_post_id=EXCLUDED.source_post_id,source_message_digest=EXCLUDED.source_message_digest,bot_post_id=EXCLUDED.bot_post_id,
          bot_message_digest=EXCLUDED.bot_message_digest,expires_at=EXCLUDED.expires_at`,
      [...scope, input.rootId, input.authorId, input.principalId, input.sourcePostId, answerDigest(input.sourceText), input.botPostId, answerDigest(input.botText)]);
      await manager.query(`INSERT INTO dev_mm_create_thread_turns(workspace_id,project_id,channel_id,root_post_id,
        author_mm_user_id,source_post_id,source_message_digest,bot_post_id,bot_message_digest) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
        ON CONFLICT DO NOTHING`, [...scope, input.rootId, input.authorId, input.sourcePostId, answerDigest(input.sourceText),
        input.botPostId, answerDigest(input.botText)]);
      return true;
    });
  }

  async readCreateThreadTurn(lease: DevMmPollLease, input: { rootId: string; authorId: string; principalId: string;
    sourcePostId: string; sourceText: string }): Promise<{ botPostId: string; botMessageDigest: string } | null> {
    if (![input.rootId, input.authorId, input.sourcePostId].every((value) => mmId.test(value)) ||
      !uuid.test(input.principalId) || !input.sourceText.trim() || input.sourceText.length > 4000)
      throw new Error("DEV_MM_CREATE_THREAD_SESSION_INVALID");
    return await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const authority = await currentDevMmPollCreateAuthority(manager, this.env, input.authorId, ["INTERNAL"]);
      if (authority.state !== "ALLOWED" || authority.principalId !== input.principalId) return null;
      const rows = await manager.query(`SELECT t.bot_post_id,t.bot_message_digest FROM dev_mm_create_thread_turns t JOIN dev_mm_create_thread_sessions s
        USING(workspace_id,project_id,channel_id,root_post_id,author_mm_user_id)
        WHERE t.workspace_id=$1 AND t.project_id=$2 AND t.channel_id=$3 AND t.root_post_id=$4
          AND t.author_mm_user_id=$5 AND s.principal_id=$6 AND t.source_post_id=$7
          AND t.source_message_digest=$8 AND s.expires_at>clock_timestamp() FOR SHARE OF t,s`,
      [...scope, input.rootId, input.authorId, input.principalId, input.sourcePostId, answerDigest(input.sourceText)]) as
        { bot_post_id: string; bot_message_digest: string }[];
      return rows.length === 1 ? { botPostId: rows[0]!.bot_post_id, botMessageDigest: rows[0]!.bot_message_digest } : null;
    });
  }

  async listCreateThreadTurns(lease: DevMmPollLease, rootId: string, authorId: string, principalId: string): Promise<string[]> {
    if (!mmId.test(rootId) || !mmId.test(authorId) || !uuid.test(principalId))
      throw new Error("DEV_MM_CREATE_THREAD_SESSION_INVALID");
    return await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const authority = await currentDevMmPollCreateAuthority(manager, this.env, authorId, ["INTERNAL"]);
      if (authority.state !== "ALLOWED" || authority.principalId !== principalId) throw new Error("DEV_MM_CREATE_THREAD_ACCESS_DENIED");
      const rows = await manager.query(`SELECT t.source_post_id FROM dev_mm_create_thread_turns t JOIN dev_mm_create_thread_sessions s
        USING(workspace_id,project_id,channel_id,root_post_id,author_mm_user_id)
        WHERE t.workspace_id=$1 AND t.project_id=$2 AND t.channel_id=$3 AND t.root_post_id=$4
          AND t.author_mm_user_id=$5 AND s.principal_id=$6 AND s.expires_at>clock_timestamp()
        ORDER BY t.source_post_id LIMIT 51 FOR SHARE OF t,s`, [...scope, rootId, authorId, principalId]) as { source_post_id: string }[];
      if (rows.length > 48) throw new Error("DEV_MM_CREATE_THREAD_CONTEXT_LIMIT");
      return rows.map((row) => row.source_post_id);
    });
  }

  async readCreateThreadSession(lease: DevMmPollLease, rootId: string, authorId: string): Promise<{
    principalId: string; sourcePostId: string; sourceMessageDigest: string; botPostId: string; botMessageDigest: string;
  } | null> {
    if (!mmId.test(rootId) || !mmId.test(authorId)) throw new Error("DEV_MM_CREATE_THREAD_SESSION_INVALID");
    return await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const authority = await currentDevMmPollCreateAuthority(manager, this.env, authorId, ["INTERNAL"]);
      if (authority.state !== "ALLOWED") return null;
      const rows = await manager.query(`SELECT principal_id,source_post_id,source_message_digest,bot_post_id,bot_message_digest
        FROM dev_mm_create_thread_sessions WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3
        AND root_post_id=$4 AND author_mm_user_id=$5 AND principal_id=$6 AND expires_at>clock_timestamp() FOR SHARE`,
      [...scope, rootId, authorId, authority.principalId]) as { principal_id: string; source_post_id: string;
        source_message_digest: string; bot_post_id: string; bot_message_digest: string }[];
      const row = rows[0];
      return rows.length === 1 && row ? { principalId: row.principal_id, sourcePostId: row.source_post_id, sourceMessageDigest: row.source_message_digest,
        botPostId: row.bot_post_id, botMessageDigest: row.bot_message_digest } : null;
    });
  }

  async closeCreateThreadSession(lease: DevMmPollLease, rootId: string, authorId: string, principalId: string): Promise<void> {
    if (!mmId.test(rootId) || !mmId.test(authorId) || !uuid.test(principalId)) throw new Error("DEV_MM_CREATE_THREAD_SESSION_INVALID");
    await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      await manager.query(`DELETE FROM dev_mm_create_thread_sessions WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3
        AND root_post_id=$4 AND author_mm_user_id=$5 AND principal_id=$6`, [...scope, rootId, authorId, principalId]);
    });
  }

  async nextCreateResult(lease: DevMmPollLease, after: string | null): Promise<DevMmCreateResult | null> {
    if (after !== null && !uuid.test(after)) throw new Error("DEV_MM_CREATE_RESULT_INVALID");
    return await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const rows = await manager.query(`SELECT id,author_mm_user_id,principal_id,channel_id,source_post_id,state,jira_issue_key
        FROM dev_mm_create_drafts d WHERE workspace_id=$1 AND project_id=$2
          AND state IN ('CREATED','NOT_SENT','AMBIGUOUS') AND ($3::uuid IS NULL OR id>$3::uuid)
          AND NOT EXISTS (SELECT 1 FROM consumer_inbox i WHERE i.consumer_key='dev-mm-create-result-v1'
            AND i.message_id=d.id::text || ':' || d.state)
        ORDER BY id LIMIT 1`, [devQaWorkspaceId, devQaProjectId, after]) as
        { id: string; author_mm_user_id: string; principal_id: string; channel_id: string; source_post_id: string;
          state: DevMmCreateResult["state"]; jira_issue_key: string | null }[];
      const row = rows[0];
      return row ? { id: row.id, authorId: row.author_mm_user_id, principalId: row.principal_id,
        channelId: row.channel_id, sourcePostId: row.source_post_id, state: row.state, issueKey: row.jira_issue_key } : null;
    });
  }

  async checkCreateResult(lease: DevMmPollLease, result: DevMmCreateResult, reserve: boolean): Promise<boolean> {
    if (!uuid.test(result.id) || !uuid.test(result.principalId) || !mmId.test(result.authorId) ||
      !mmId.test(result.channelId) || !["CREATED", "NOT_SENT", "AMBIGUOUS"].includes(result.state) ||
      (result.state === "CREATED" ? !/^RNDB2C-[1-9][0-9]{0,15}$/u.test(result.issueKey ?? "")
        : result.state === "NOT_SENT" && result.issueKey !== null)) throw new Error("DEV_MM_CREATE_RESULT_INVALID");
    return await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const authority = await currentDevMmPollCreateAuthority(manager, this.env, result.authorId, ["INTERNAL"]);
      if (authority.state !== "ALLOWED" || authority.principalId !== result.principalId ||
        (result.channelId !== devMattermostChannelId && !(await isDevMmDirectChannelActive(manager, this.env, result)))) return false;
      const rows = await manager.query(`SELECT id FROM dev_mm_create_drafts WHERE id=$1 AND workspace_id=$2
        AND project_id=$3 AND author_mm_user_id=$4 AND principal_id=$5 AND channel_id=$6
        AND state=$7 AND jira_issue_key IS NOT DISTINCT FROM $8 AND ($9::text IS NULL OR source_post_id=$9) FOR SHARE`, [result.id, devQaWorkspaceId,
        devQaProjectId, result.authorId, result.principalId, result.channelId, result.state, result.issueKey, result.sourcePostId ?? null]) as unknown[];
      if (rows.length !== 1) return false;
      const messageId = `${result.id}:${result.state}`;
      const recent = await manager.query(`SELECT EXISTS (
        SELECT 1 FROM dev_mm_poll_inbox WHERE workspace_id=$1 AND project_id=$2 AND author_mm_user_id=$3
          AND dm_attempted_at>clock_timestamp()-($4::integer * interval '1 second')
        UNION ALL SELECT 1 FROM dev_mm_direct_inbox WHERE workspace_id=$1 AND project_id=$2 AND author_mm_user_id=$3
          AND delivery_attempted_at>clock_timestamp()-($4::integer * interval '1 second')
        UNION ALL SELECT 1 FROM consumer_inbox i JOIN dev_mm_create_drafts d
          ON i.message_id IN (d.id::text || ':CREATED',d.id::text || ':NOT_SENT',d.id::text || ':AMBIGUOUS')
          WHERE i.consumer_key='dev-mm-create-result-v1' AND i.message_id<>$5 AND d.workspace_id=$1
            AND d.project_id=$2 AND d.author_mm_user_id=$3
            AND i.processed_at>clock_timestamp()-($4::integer * interval '1 second')
        UNION ALL SELECT 1 FROM consumer_inbox i JOIN dev_mm_assign_drafts d
          ON i.message_id IN (d.id::text || ':APPLIED',d.id::text || ':NOT_SENT',d.id::text || ':AMBIGUOUS')
          WHERE i.consumer_key='dev-mm-assign-result-v1' AND d.workspace_id=$1 AND d.project_id=$2
            AND d.author_mm_user_id=$3 AND i.processed_at>clock_timestamp()-($4::integer * interval '1 second')
      ) AS busy`, [devQaWorkspaceId, devQaProjectId, result.authorId, devMmPollBoundRateSeconds, messageId]) as { busy: boolean }[];
      if (recent[0]?.busy !== false) return false;
      if (!reserve) return true;
      const inserted = returned(await manager.query(`INSERT INTO consumer_inbox(consumer_key,message_id,message_hash,processed_at)
        VALUES('dev-mm-create-result-v1',$1,$2,clock_timestamp()) ON CONFLICT DO NOTHING RETURNING message_id`,
      [messageId, createHash("sha256").update(messageId).digest("hex")]));
      return inserted.length === 1;
    });
  }

  private async saveAgentEvidence(manager: EntityManager, channelId: string, botPostId: string, evidence: DevMmAgentEvidence): Promise<void> {
    const reads = JSON.stringify(evidence.reads);
    if (typeof evidence.answer !== "string" || !evidence.answer.trim() || evidence.answer.length > 4000 ||
      !Array.isArray(evidence.reads) || evidence.reads.length > 64 || Buffer.byteLength(reads, "utf8") > 32000)
      throw new Error("DEV_MM_AGENT_EVIDENCE_INVALID");
    await manager.query(
      `INSERT INTO dev_mm_agent_evidence(workspace_id,project_id,channel_id,bot_post_id,answer_digest,reads)
       VALUES($1,$2,$3,$4,$5,$6::jsonb)`,
      [devQaWorkspaceId, devQaProjectId, channelId, botPostId, answerDigest(evidence.answer), reads],
    );
  }

  async readAgentEvidence(lease: DevMmPollLease, channel: DevMmDirectChannel, postId: string, answer: string): Promise<DevMmAgentReadEvidence[] | null> {
    if (!mmId.test(channel.channelId) || !mmId.test(channel.authorId) || !uuid.test(channel.principalId) ||
      !mmId.test(postId) || typeof answer !== "string" || answer.length > 4000) throw new Error("DEV_MM_AGENT_EVIDENCE_INVALID");
    return await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const authority = await currentDevMmPollReadAuthority(manager, this.env, channel.authorId);
      if (authority.state !== "ALLOWED" || authority.principalId !== channel.principalId) return null;
      const rows = await manager.query(
        `SELECT e.reads FROM dev_mm_agent_evidence e JOIN dev_mm_direct_origins o
         ON (o.workspace_id,o.project_id,o.channel_id,o.bot_post_id)=(e.workspace_id,e.project_id,e.channel_id,e.bot_post_id)
         WHERE e.workspace_id=$1 AND e.project_id=$2 AND e.channel_id=$3 AND e.bot_post_id=$4
           AND o.author_mm_user_id=$5 AND o.principal_id=$6 AND e.answer_digest=$7
           AND o.created_at>clock_timestamp()-interval '7 days' FOR SHARE OF e,o`,
        [devQaWorkspaceId, devQaProjectId, channel.channelId, postId, channel.authorId, channel.principalId, answerDigest(answer)],
      ) as { reads: unknown }[];
      const reads = rows[0]?.reads;
      return rows.length === 1 && Array.isArray(reads) && reads.length <= 64 ? reads as DevMmAgentReadEvidence[] : null;
    });
  }

  async acquire(owner: string): Promise<DevMmPollLease | null> {
    this.assertEnabled();
    if (!uuid.test(owner)) throw new Error("DEV_MM_POLL_STORE_DENIED");
    return await this.source.transaction(async (manager) => {
      await manager.query(
        "INSERT INTO dev_mm_poll_cursors(workspace_id,project_id,channel_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
        scope,
      );
      const rows = returned<{ fence: string; initialized: boolean; anchor_post_id: string | null }>(
        await manager.query(
          "UPDATE dev_mm_poll_cursors SET lease_owner=$4,lease_until=clock_timestamp()+interval '60 seconds',fence=fence+1,updated_at=clock_timestamp() WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3 AND polling_state='ACTIVE' AND (lease_until IS NULL OR lease_until<=clock_timestamp()) RETURNING fence::text,initialized,anchor_post_id",
          [...scope, owner],
        ),
      );
      if (!rows.length) return null;
      await manager.query(
        "UPDATE dev_mm_poll_inbox SET processing_state='PENDING',processing_fence=NULL,updated_at=clock_timestamp() WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3 AND processing_state='PROCESSING'",
        scope,
      );
      return {
        owner,
        fence: rows[0]!.fence,
        initialized: rows[0]!.initialized,
        anchorPostId: rows[0]!.anchor_post_id,
      };
    });
  }

  async renew(lease: DevMmPollLease): Promise<void> {
    await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      await manager.query(
        "UPDATE dev_mm_poll_cursors SET lease_until=clock_timestamp()+interval '60 seconds',updated_at=clock_timestamp() WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3",
        scope,
      );
    });
  }

  async release(lease: DevMmPollLease): Promise<void> {
    await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      await manager.query(
        "UPDATE dev_mm_poll_cursors SET lease_owner=NULL,lease_until=NULL,updated_at=clock_timestamp() WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3",
        scope,
      );
    });
  }

  async pause(lease: DevMmPollLease, delayMs: number): Promise<void> {
    if (!Number.isInteger(delayMs) || delayMs < 1_000 || delayMs > 300_000)
      throw new Error("DEV_MM_POLL_INPUT_INVALID");
    await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      await manager.query(
        "UPDATE dev_mm_poll_cursors SET lease_until=clock_timestamp()+($4::integer * interval '1 millisecond'),updated_at=clock_timestamp() WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3",
        [...scope, delayMs],
      );
    });
  }

  async initialize(lease: DevMmPollLease, latestPostId: string | null): Promise<void> {
    if (latestPostId !== null && !mmId.test(latestPostId))
      throw new Error("DEV_MM_POLL_INPUT_INVALID");
    await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const rows = returned(
        await manager.query(
          "UPDATE dev_mm_poll_cursors SET initialized=true,anchor_post_id=$4,updated_at=clock_timestamp() WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3 AND initialized=false RETURNING 1",
          [...scope, latestPostId],
        ),
      );
      if (rows.length !== 1) throw new Error("DEV_MM_POLL_CURSOR_CONFLICT");
    });
  }

  async registerDirectDelivery(
    lease: DevMmPollLease,
    input: DevMmDirectChannel & { sourcePostId: string; botPostId: string; evidence?: DevMmAgentEvidence },
  ): Promise<boolean> {
    if (!mmId.test(input.channelId) || !mmId.test(input.authorId) || !uuid.test(input.principalId) ||
      !mmId.test(input.anchorPostId) || input.anchorPostId !== input.botPostId ||
      !mmId.test(input.sourcePostId) || !mmId.test(input.botPostId))
      throw new Error("DEV_MM_DIRECT_INPUT_INVALID");
    return await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const authority = await currentDevMmPollReadAuthority(manager, this.env, input.authorId);
      if (authority.state !== "ALLOWED" || authority.principalId !== input.principalId) return false;
      const source = await manager.query(
        `SELECT 1 FROM dev_mm_poll_inbox WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3
         AND post_id=$4 AND author_mm_user_id=$5 AND dm_state IN ('IN_FLIGHT','SENT') FOR SHARE`,
        [...scope, input.sourcePostId, input.authorId],
      ) as unknown[];
      if (source.length !== 1) return false;
      await manager.query(
        `INSERT INTO dev_mm_direct_channels(workspace_id,project_id,channel_id,author_mm_user_id,principal_id,anchor_post_id)
         VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
        [devQaWorkspaceId, devQaProjectId, input.channelId, input.authorId, input.principalId, input.anchorPostId],
      );
      const channels = await manager.query(
        `SELECT 1 FROM dev_mm_direct_channels WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3
         AND author_mm_user_id=$4 AND principal_id=$5 AND polling_state='ACTIVE' FOR UPDATE`,
        [devQaWorkspaceId, devQaProjectId, input.channelId, input.authorId, input.principalId],
      ) as unknown[];
      if (channels.length !== 1) return false;
      await manager.query(
        `UPDATE dev_mm_direct_channels SET updated_at=clock_timestamp()
         WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3 AND author_mm_user_id=$4 AND principal_id=$5`,
        [devQaWorkspaceId, devQaProjectId, input.channelId, input.authorId, input.principalId],
      );
      await manager.query(
        `INSERT INTO dev_mm_direct_origins(workspace_id,project_id,channel_id,author_mm_user_id,principal_id,bot_post_id,source_post_id)
         VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
        [devQaWorkspaceId, devQaProjectId, input.channelId, input.authorId, input.principalId, input.botPostId, input.sourcePostId],
      );
      const origins = await manager.query(
        `SELECT 1 FROM dev_mm_direct_origins WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3
         AND author_mm_user_id=$4 AND principal_id=$5 AND bot_post_id=$6 AND source_post_id=$7 AND source_kind='PUBLIC' FOR SHARE`,
        [devQaWorkspaceId, devQaProjectId, input.channelId, input.authorId, input.principalId, input.botPostId, input.sourcePostId],
      ) as unknown[];
      if (origins.length !== 1) throw new Error("DEV_MM_DIRECT_ORIGIN_CONFLICT");
      if (input.evidence) await this.saveAgentEvidence(manager, input.channelId, input.botPostId, input.evidence);
      return true;
    });
  }

  async acceptDirectPage(
    lease: DevMmPollLease,
    channel: DevMmDirectChannel,
    anchorPostId: string,
    postIds: readonly string[],
  ): Promise<boolean> {
    if (!mmId.test(channel.channelId) || !mmId.test(channel.authorId) || !uuid.test(channel.principalId) ||
      !mmId.test(channel.anchorPostId) || !mmId.test(anchorPostId) || postIds.length > 500 ||
      postIds.some((postId) => !mmId.test(postId)) || new Set(postIds).size !== postIds.length)
      throw new Error("DEV_MM_DIRECT_INPUT_INVALID");
    return await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const authority = await currentDevMmPollReadAuthority(manager, this.env, channel.authorId);
      if (authority.state !== "ALLOWED" || authority.principalId !== channel.principalId) return false;
      const updated = returned(await manager.query(
        `UPDATE dev_mm_direct_channels SET updated_at=CASE WHEN anchor_post_id IS DISTINCT FROM $7 THEN clock_timestamp() ELSE updated_at END,anchor_post_id=$7
         WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3 AND author_mm_user_id=$4
           AND principal_id=$5 AND anchor_post_id=$6 AND polling_state='ACTIVE' RETURNING 1`,
        [devQaWorkspaceId, devQaProjectId, channel.channelId, channel.authorId, channel.principalId, channel.anchorPostId, anchorPostId],
      ));
      if (updated.length !== 1) throw new Error("DEV_MM_DIRECT_CURSOR_CONFLICT");
      for (const postId of postIds) {
        await manager.query(
          `INSERT INTO dev_mm_direct_inbox(workspace_id,project_id,channel_id,author_mm_user_id,principal_id,post_id)
           VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
          [devQaWorkspaceId, devQaProjectId, channel.channelId, channel.authorId, channel.principalId, postId],
        );
      }
      return true;
    });
  }

  async recoverDirectInbox(lease: DevMmPollLease): Promise<void> {
    await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      await manager.query(
        `UPDATE dev_mm_direct_inbox SET processing_state='FINISHED',processing_fence=NULL,
           delivery_state='UNKNOWN',result_code='AMBIGUOUS',updated_at=clock_timestamp()
         WHERE workspace_id=$1 AND project_id=$2 AND processing_state='PROCESSING' AND delivery_state='IN_FLIGHT'`,
        [devQaWorkspaceId, devQaProjectId],
      );
      await manager.query(
        `UPDATE dev_mm_direct_inbox SET processing_state='PENDING',processing_fence=NULL,updated_at=clock_timestamp()
         WHERE workspace_id=$1 AND project_id=$2 AND processing_state='PROCESSING' AND delivery_state='NOT_STARTED'`,
        [devQaWorkspaceId, devQaProjectId],
      );
    });
  }

  async cleanupDirect(lease: DevMmPollLease): Promise<void> {
    await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      await manager.query(
        `DELETE FROM dev_mm_direct_inbox WHERE (workspace_id,project_id,channel_id,post_id) IN (
           SELECT workspace_id,project_id,channel_id,post_id FROM dev_mm_direct_inbox
           WHERE workspace_id=$1 AND project_id=$2 AND processing_state='FINISHED'
             AND updated_at<clock_timestamp()-interval '7 days' ORDER BY updated_at LIMIT 100)`,
        [devQaWorkspaceId, devQaProjectId],
      );
      await manager.query(
        `DELETE FROM dev_mm_direct_origins WHERE (workspace_id,project_id,channel_id,bot_post_id) IN (
           SELECT workspace_id,project_id,channel_id,bot_post_id FROM dev_mm_direct_origins
           WHERE workspace_id=$1 AND project_id=$2 AND created_at<clock_timestamp()-interval '7 days'
           ORDER BY created_at LIMIT 100)`,
        [devQaWorkspaceId, devQaProjectId],
      );
      await manager.query(
        `DELETE FROM dev_mm_direct_channels c WHERE (workspace_id,project_id,channel_id) IN (
           SELECT workspace_id,project_id,channel_id FROM dev_mm_direct_channels d
           WHERE d.workspace_id=$1 AND d.project_id=$2 AND d.updated_at<clock_timestamp()-interval '7 days'
             AND NOT EXISTS (SELECT 1 FROM dev_mm_direct_inbox i WHERE i.workspace_id=d.workspace_id
               AND i.project_id=d.project_id AND i.channel_id=d.channel_id)
             AND NOT EXISTS (SELECT 1 FROM dev_mm_direct_origins o WHERE o.workspace_id=d.workspace_id
               AND o.project_id=d.project_id AND o.channel_id=d.channel_id)
           ORDER BY d.updated_at LIMIT 100)`,
        [devQaWorkspaceId, devQaProjectId],
      );
    });
  }

  async nextDirectChannel(lease: DevMmPollLease): Promise<DevMmDirectChannel | null> {
    return await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const rows = returned<{ channel_id: string; author_mm_user_id: string; principal_id: string; anchor_post_id: string }>(
        await manager.query(
          `UPDATE dev_mm_direct_channels SET checked_at=clock_timestamp()
           WHERE (workspace_id,project_id,channel_id)=(SELECT workspace_id,project_id,channel_id
             FROM dev_mm_direct_channels WHERE workspace_id=$1 AND project_id=$2 AND polling_state='ACTIVE'
               AND (checked_at IS NULL OR checked_at<clock_timestamp()-interval '15 seconds')
             ORDER BY checked_at ASC NULLS FIRST,channel_id LIMIT 1 FOR UPDATE SKIP LOCKED)
           RETURNING channel_id,author_mm_user_id,principal_id,anchor_post_id`,
          [devQaWorkspaceId, devQaProjectId],
        ),
      );
      const row = rows[0];
      return row ? { channelId: row.channel_id, authorId: row.author_mm_user_id,
        principalId: row.principal_id, anchorPostId: row.anchor_post_id } : null;
    });
  }

  async stopDirectChannel(lease: DevMmPollLease, channel: DevMmDirectChannel): Promise<void> {
    if (!mmId.test(channel.channelId) || !mmId.test(channel.authorId) || !uuid.test(channel.principalId) ||
      !mmId.test(channel.anchorPostId)) throw new Error("DEV_MM_DIRECT_INPUT_INVALID");
    await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const rows = returned(await manager.query(
        `UPDATE dev_mm_direct_channels SET polling_state='STOPPED_ANCHOR_MISSING',updated_at=clock_timestamp()
         WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3 AND author_mm_user_id=$4 AND principal_id=$5
           AND anchor_post_id=$6 AND polling_state='ACTIVE' RETURNING 1`,
        [devQaWorkspaceId, devQaProjectId, channel.channelId, channel.authorId, channel.principalId, channel.anchorPostId],
      ));
      if (rows.length !== 1) throw new Error("DEV_MM_DIRECT_CURSOR_CONFLICT");
    });
  }

  async claimDirect(lease: DevMmPollLease): Promise<(DevMmDirectChannel & { postId: string }) | null> {
    return await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const rows = returned<{ channel_id: string; author_mm_user_id: string; principal_id: string; anchor_post_id: string; post_id: string }>(
        await manager.query(
          `SELECT i.channel_id,i.author_mm_user_id,i.principal_id,c.anchor_post_id,i.post_id
           FROM dev_mm_direct_inbox i JOIN dev_mm_direct_channels c USING (workspace_id,project_id,channel_id)
           WHERE i.workspace_id=$1 AND i.project_id=$2 AND i.processing_state='PENDING'
             AND i.delivery_state='NOT_STARTED' AND i.ready_at<=clock_timestamp() AND c.polling_state='ACTIVE'
             AND NOT EXISTS (SELECT 1 FROM dev_mm_direct_inbox earlier WHERE earlier.workspace_id=i.workspace_id
               AND earlier.project_id=i.project_id AND earlier.channel_id=i.channel_id AND earlier.sequence_id<i.sequence_id
               AND earlier.processing_state<>'FINISHED')
           ORDER BY i.sequence_id LIMIT 1 FOR UPDATE OF i SKIP LOCKED`,
          [devQaWorkspaceId, devQaProjectId],
        ),
      );
      const row = rows[0];
      if (!row) return null;
      const authority = await currentDevMmPollReadAuthority(manager, this.env, row.author_mm_user_id);
      const allowed = authority.state === "ALLOWED" && authority.principalId === row.principal_id;
      const updated = returned(await manager.query(
        allowed
          ? `UPDATE dev_mm_direct_inbox SET processing_state='PROCESSING',processing_fence=$5,updated_at=clock_timestamp()
             WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3 AND post_id=$4 AND processing_state='PENDING' RETURNING 1`
          : `UPDATE dev_mm_direct_inbox SET processing_state='FINISHED',delivery_state='SKIPPED',result_code='DENIED',updated_at=clock_timestamp()
             WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3 AND post_id=$4 AND processing_state='PENDING' RETURNING 1`,
        allowed ? [devQaWorkspaceId, devQaProjectId, row.channel_id, row.post_id, lease.fence]
          : [devQaWorkspaceId, devQaProjectId, row.channel_id, row.post_id],
      ));
      if (updated.length !== 1) throw new Error("DEV_MM_DIRECT_STATE_CONFLICT");
      return allowed ? { channelId: row.channel_id, authorId: row.author_mm_user_id,
        principalId: row.principal_id, anchorPostId: row.anchor_post_id, postId: row.post_id } : null;
    });
  }

  async deferDirect(lease: DevMmPollLease, item: DevMmDirectChannel & { postId: string }): Promise<void> {
    if (!mmId.test(item.channelId) || !mmId.test(item.authorId) || !uuid.test(item.principalId) || !mmId.test(item.postId))
      throw new Error("DEV_MM_DIRECT_INPUT_INVALID");
    await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const rows = returned(await manager.query(
        `UPDATE dev_mm_direct_inbox SET processing_state='PENDING',processing_fence=NULL,
           ready_at=clock_timestamp()+interval '15 seconds',updated_at=clock_timestamp()
         WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3 AND author_mm_user_id=$4
           AND principal_id=$5 AND post_id=$6 AND processing_state='PROCESSING'
           AND processing_fence=$7 AND delivery_state='NOT_STARTED' RETURNING 1`,
        [devQaWorkspaceId, devQaProjectId, item.channelId, item.authorId, item.principalId, item.postId, lease.fence],
      ));
      if (rows.length !== 1) throw new Error("DEV_MM_DIRECT_STATE_CONFLICT");
    });
  }

  async directClarificationState(
    lease: DevMmPollLease,
    item: DevMmDirectChannel & { postId: string },
    rootId: string,
  ): Promise<"NONE" | "WAIT" | "CONSUMED"> {
    if (!mmId.test(item.channelId) || !mmId.test(item.authorId) || !uuid.test(item.principalId) ||
      !mmId.test(item.postId) || (rootId !== "" && !mmId.test(rootId)))
      throw new Error("DEV_MM_DIRECT_INPUT_INVALID");
    if (!rootId) return "NONE";
    return await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const rows = await manager.query(
        `SELECT state,reply_post_id FROM dev_mm_clarifications WHERE workspace_id=$1 AND project_id=$2
           AND author_mm_user_id=$3 AND principal_id=$4 AND dm_channel_id=$5 AND prompt_post_id=$6
           AND (state IN ('PENDING','PROCESSING') OR reply_post_id=$7) ORDER BY created_at DESC LIMIT 1 FOR SHARE`,
        [devQaWorkspaceId, devQaProjectId, item.authorId, item.principalId, item.channelId, rootId, item.postId],
      ) as { state: string; reply_post_id: string | null }[];
      if (!rows.length) return "NONE";
      if (rows[0]!.state === "PENDING" || rows[0]!.state === "PROCESSING") return "WAIT";
      return rows[0]!.reply_post_id === item.postId ? "CONSUMED" : "NONE";
    });
  }

  async isDirectClarificationPrompt(lease: DevMmPollLease, channel: DevMmDirectChannel, postId: string): Promise<boolean> {
    if (!mmId.test(channel.channelId) || !mmId.test(channel.authorId) || !uuid.test(channel.principalId) || !mmId.test(postId))
      throw new Error("DEV_MM_DIRECT_INPUT_INVALID");
    return await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const rows = await manager.query(
        `SELECT 1 FROM dev_mm_clarifications WHERE workspace_id=$1 AND project_id=$2 AND author_mm_user_id=$3
           AND principal_id=$4 AND dm_channel_id=$5 AND prompt_post_id=$6 FOR SHARE`,
        [devQaWorkspaceId, devQaProjectId, channel.authorId, channel.principalId, channel.channelId, postId],
      ) as unknown[];
      return rows.length > 0;
    });
  }

  async resolveDirectOrigin(
    lease: DevMmPollLease,
    channel: DevMmDirectChannel,
    botPostId: string,
  ): Promise<DevMmDirectOrigin | null> {
    if (!mmId.test(channel.channelId) || !mmId.test(channel.authorId) || !uuid.test(channel.principalId) || !mmId.test(botPostId))
      throw new Error("DEV_MM_DIRECT_INPUT_INVALID");
    return await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const authority = await currentDevMmPollReadAuthority(manager, this.env, channel.authorId);
      if (authority.state !== "ALLOWED" || authority.principalId !== channel.principalId) return null;
      const rows = await manager.query(
        `SELECT o.source_post_id,o.source_kind FROM dev_mm_direct_origins o
         WHERE o.workspace_id=$1 AND o.project_id=$2 AND o.channel_id=$3 AND o.author_mm_user_id=$4
           AND o.principal_id=$5 AND o.bot_post_id=$7 AND o.created_at>clock_timestamp()-interval '7 days'
           AND ((o.source_kind='PUBLIC' AND EXISTS (SELECT 1 FROM dev_mm_poll_inbox i
             WHERE i.workspace_id=o.workspace_id AND i.project_id=o.project_id AND i.channel_id=$6
             AND i.post_id=o.source_post_id AND i.author_mm_user_id=o.author_mm_user_id
             AND i.processing_state='FINISHED' AND i.result_code='DELIVERED' AND i.dm_state='SENT' AND i.thread_state='SENT'))
           OR (o.source_kind='DIRECT' AND EXISTS (SELECT 1 FROM dev_mm_direct_inbox i
             WHERE i.workspace_id=o.workspace_id AND i.project_id=o.project_id AND i.channel_id=o.channel_id
             AND i.post_id=o.source_post_id AND i.author_mm_user_id=o.author_mm_user_id AND i.principal_id=o.principal_id
             AND i.processing_state='FINISHED' AND i.delivery_state='SENT')))
         FOR SHARE OF o`,
        [devQaWorkspaceId, devQaProjectId, channel.channelId, channel.authorId, channel.principalId, devMattermostChannelId, botPostId],
      ) as { source_post_id: string; source_kind: "PUBLIC" | "DIRECT" }[];
      const row = rows[0];
      return rows.length === 1 && row && mmId.test(row.source_post_id) && ["PUBLIC", "DIRECT"].includes(row.source_kind)
        ? { sourcePostId: row.source_post_id, sourceKind: row.source_kind } : null;
    });
  }

  async hasDeliveredDirectInput(lease: DevMmPollLease, channel: DevMmDirectChannel, postId: string): Promise<boolean> {
    if (!mmId.test(channel.channelId) || !mmId.test(channel.authorId) || !uuid.test(channel.principalId) || !mmId.test(postId))
      throw new Error("DEV_MM_DIRECT_INPUT_INVALID");
    return await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const authority = await currentDevMmPollReadAuthority(manager, this.env, channel.authorId);
      if (authority.state !== "ALLOWED" || authority.principalId !== channel.principalId) return false;
      const rows = await manager.query(
        `SELECT 1 FROM dev_mm_direct_inbox WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3
           AND author_mm_user_id=$4 AND principal_id=$5 AND post_id=$6 AND processing_state='FINISHED'
           AND delivery_state='SENT' AND updated_at>clock_timestamp()-interval '7 days' FOR SHARE`,
        [devQaWorkspaceId, devQaProjectId, channel.channelId, channel.authorId, channel.principalId, postId],
      ) as unknown[];
      return rows.length === 1;
    });
  }

  async reserveDirectDelivery(lease: DevMmPollLease, item: DevMmDirectChannel & { postId: string }): Promise<boolean> {
    if (!mmId.test(item.channelId) || !mmId.test(item.authorId) || !uuid.test(item.principalId) || !mmId.test(item.postId))
      throw new Error("DEV_MM_DIRECT_INPUT_INVALID");
    return await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const authority = await currentDevMmPollReadAuthority(manager, this.env, item.authorId);
      if (authority.state !== "ALLOWED" || authority.principalId !== item.principalId) return false;
      const rows = returned(await manager.query(
        `UPDATE dev_mm_direct_inbox AS target SET delivery_state='IN_FLIGHT',delivery_attempted_at=clock_timestamp(),updated_at=clock_timestamp()
         WHERE target.workspace_id=$1 AND target.project_id=$2 AND target.channel_id=$3 AND target.author_mm_user_id=$4
           AND target.principal_id=$5 AND target.post_id=$6 AND target.processing_state='PROCESSING'
           AND target.processing_fence=$7 AND target.delivery_state='NOT_STARTED'
           AND NOT EXISTS (SELECT 1 FROM dev_mm_direct_inbox prior WHERE prior.workspace_id=target.workspace_id
             AND prior.project_id=target.project_id AND prior.author_mm_user_id=target.author_mm_user_id
             AND prior.delivery_attempted_at>clock_timestamp()-interval '15 seconds')
           AND NOT EXISTS (SELECT 1 FROM dev_mm_poll_inbox prior WHERE prior.workspace_id=target.workspace_id
             AND prior.project_id=target.project_id AND prior.author_mm_user_id=target.author_mm_user_id
             AND (prior.dm_attempted_at>clock_timestamp()-interval '15 seconds' OR
               (prior.dm_state='SKIPPED' AND prior.thread_state IN ('IN_FLIGHT','SENT','UNKNOWN')
                 AND prior.updated_at>clock_timestamp()-interval '15 seconds')))
           AND NOT EXISTS (SELECT 1 FROM dev_mm_clarifications prior WHERE prior.workspace_id=target.workspace_id
             AND prior.project_id=target.project_id AND prior.author_mm_user_id=target.author_mm_user_id
             AND prior.response_state IN ('IN_FLIGHT','SENT','UNKNOWN') AND prior.updated_at>clock_timestamp()-interval '15 seconds') RETURNING 1`,
        [devQaWorkspaceId, devQaProjectId, item.channelId, item.authorId, item.principalId, item.postId, lease.fence],
      ));
      return rows.length === 1;
    });
  }

  async finishDirect(
    lease: DevMmPollLease,
    item: DevMmDirectChannel & { postId: string },
    result: "SENT" | "UNKNOWN" | "SKIPPED",
    origin?: DevMmDirectOrigin & { botPostId: string; evidence?: DevMmAgentEvidence },
  ): Promise<void> {
    if (!mmId.test(item.channelId) || !mmId.test(item.authorId) || !uuid.test(item.principalId) ||
      !mmId.test(item.postId) || !["SENT", "UNKNOWN", "SKIPPED"].includes(result) ||
      (origin !== undefined && (result !== "SENT" || !mmId.test(origin.botPostId) || !mmId.test(origin.sourcePostId) ||
        !["PUBLIC", "DIRECT"].includes(origin.sourceKind))))
      throw new Error("DEV_MM_DIRECT_INPUT_INVALID");
    await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      if (origin) {
        const source = await manager.query(origin.sourceKind === "PUBLIC"
          ?
          `SELECT 1 FROM dev_mm_poll_inbox WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3
             AND post_id=$4 AND author_mm_user_id=$5 AND processing_state='FINISHED'
             AND result_code='DELIVERED' AND dm_state='SENT' AND thread_state='SENT' FOR SHARE`
          : `SELECT 1 FROM dev_mm_direct_inbox WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3
             AND post_id=$4 AND author_mm_user_id=$5 AND principal_id=$6 AND
               ((processing_state='FINISHED' AND delivery_state='SENT') OR
                (post_id=$7 AND processing_state='PROCESSING' AND delivery_state='IN_FLIGHT' AND processing_fence=$8)) FOR SHARE`,
          origin.sourceKind === "PUBLIC" ? [...scope, origin.sourcePostId, item.authorId]
            : [devQaWorkspaceId, devQaProjectId, item.channelId, origin.sourcePostId, item.authorId, item.principalId, item.postId, lease.fence],
        ) as unknown[];
        if (source.length !== 1) throw new Error("DEV_MM_DIRECT_ORIGIN_CONFLICT");
        await manager.query(
          `INSERT INTO dev_mm_direct_origins(workspace_id,project_id,channel_id,author_mm_user_id,principal_id,bot_post_id,source_post_id,source_kind)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
          [devQaWorkspaceId, devQaProjectId, item.channelId, item.authorId, item.principalId, origin.botPostId, origin.sourcePostId, origin.sourceKind],
        );
        const origins = await manager.query(
          `SELECT 1 FROM dev_mm_direct_origins WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3
             AND author_mm_user_id=$4 AND principal_id=$5 AND bot_post_id=$6 AND source_post_id=$7 AND source_kind=$8 FOR SHARE`,
          [devQaWorkspaceId, devQaProjectId, item.channelId, item.authorId, item.principalId, origin.botPostId, origin.sourcePostId, origin.sourceKind],
        ) as unknown[];
        if (origins.length !== 1) throw new Error("DEV_MM_DIRECT_ORIGIN_CONFLICT");
        if (origin.evidence) await this.saveAgentEvidence(manager, item.channelId, origin.botPostId, origin.evidence);
      }
      const rows = returned(await manager.query(
        `UPDATE dev_mm_direct_inbox SET processing_state='FINISHED',processing_fence=NULL,delivery_state=$8,
           result_code=$8,updated_at=clock_timestamp() WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3
           AND author_mm_user_id=$4 AND principal_id=$5 AND post_id=$6 AND processing_state='PROCESSING'
           AND processing_fence=$7 AND delivery_state=CASE WHEN $8='SKIPPED' THEN 'NOT_STARTED' ELSE 'IN_FLIGHT' END RETURNING 1`,
        [devQaWorkspaceId, devQaProjectId, item.channelId, item.authorId, item.principalId, item.postId, lease.fence, result],
      ));
      if (rows.length !== 1) throw new Error("DEV_MM_DIRECT_STATE_CONFLICT");
    });
  }

  async accept(
    lease: DevMmPollLease,
    previousAnchor: string | null,
    newAnchor: string,
    posts: readonly { postId: string; authorId: string }[],
  ): Promise<void> {
    if (
      !mmId.test(newAnchor) ||
      (previousAnchor !== null && !mmId.test(previousAnchor)) ||
      posts.length > 500 ||
      posts.some((post) => !mmId.test(post.postId) || !mmId.test(post.authorId))
    )
      throw new Error("DEV_MM_POLL_INPUT_INVALID");
    await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const rows = returned(
        await manager.query(
          "UPDATE dev_mm_poll_cursors SET anchor_post_id=$5,updated_at=clock_timestamp() WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3 AND initialized=true AND anchor_post_id IS NOT DISTINCT FROM $4 RETURNING 1",
          [...scope, previousAnchor, newAnchor],
        ),
      );
      if (rows.length !== 1) throw new Error("DEV_MM_POLL_CURSOR_CONFLICT");
      for (const post of posts) {
        await manager.query(
          "INSERT INTO dev_mm_poll_inbox(workspace_id,project_id,channel_id,post_id,author_mm_user_id) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
          [...scope, post.postId, post.authorId],
        );
        const existing = (await manager.query(
          "SELECT author_mm_user_id FROM dev_mm_poll_inbox WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3 AND post_id=$4 FOR SHARE",
          [...scope, post.postId],
        )) as { author_mm_user_id: string }[];
        if (existing.length !== 1 || existing[0]!.author_mm_user_id !== post.authorId)
          throw new Error("DEV_MM_POLL_INPUT_CONFLICT");
      }
    });
  }

  async stopMissingAnchor(lease: DevMmPollLease): Promise<void> {
    await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      await manager.query(
        "UPDATE dev_mm_poll_cursors SET polling_state='STOPPED_ANCHOR_MISSING',lease_owner=NULL,lease_until=NULL,updated_at=clock_timestamp() WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3",
        scope,
      );
    });
  }

  async claim(
    lease: DevMmPollLease,
  ): Promise<{ postId: string; authorId: string; dmState: string; threadState: string } | null> {
    return await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const rows = returned<{
        post_id: string;
        author_mm_user_id: string;
        dm_state: string;
        thread_state: string;
      }>(
        await manager.query(
          "UPDATE dev_mm_poll_inbox SET processing_state='PROCESSING',processing_fence=$4,updated_at=clock_timestamp() WHERE (workspace_id,project_id,channel_id,post_id)=(SELECT workspace_id,project_id,channel_id,post_id FROM dev_mm_poll_inbox WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3 AND processing_state='PENDING' ORDER BY updated_at,created_at,post_id FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING post_id,author_mm_user_id,dm_state,thread_state",
          [...scope, lease.fence],
        ),
      );
      return rows[0]
        ? {
            postId: rows[0].post_id,
            authorId: rows[0].author_mm_user_id,
            dmState: rows[0].dm_state,
            threadState: rows[0].thread_state,
          }
        : null;
    });
  }

  async defer(lease: DevMmPollLease, postId: string): Promise<void> {
    if (!mmId.test(postId)) throw new Error("DEV_MM_POLL_INPUT_INVALID");
    await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const rows = returned(
        await manager.query(
          "UPDATE dev_mm_poll_inbox SET processing_state='PENDING',processing_fence=NULL,updated_at=clock_timestamp() WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3 AND post_id=$4 AND processing_state='PROCESSING' AND processing_fence=$5 AND dm_state='NOT_STARTED' RETURNING 1",
          [...scope, postId, lease.fence],
        ),
      );
      if (rows.length !== 1) throw new Error("DEV_MM_POLL_STATE_CONFLICT");
    });
  }

  async hasDeliveredThreadRoot(lease: DevMmPollLease, postId: string, authorId: string, allowPublic = false): Promise<boolean> {
    if (!mmId.test(postId) || !mmId.test(authorId)) throw new Error("DEV_MM_POLL_INPUT_INVALID");
    return await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const rows = await manager.query(
        `SELECT 1 FROM dev_mm_poll_inbox i WHERE i.workspace_id=$1 AND i.project_id=$2 AND i.channel_id=$3
         AND i.post_id=$4 AND i.author_mm_user_id=$5 AND i.processing_state='FINISHED'
         AND i.result_code='DELIVERED' AND (i.dm_state='SENT' OR ($6::boolean AND i.dm_state='SKIPPED')) AND i.thread_state='SENT'
         AND i.created_at>clock_timestamp()-interval '7 days'
         AND (NOT EXISTS (SELECT 1 FROM dev_mm_clarifications c WHERE c.workspace_id=i.workspace_id
           AND c.project_id=i.project_id AND c.author_mm_user_id=i.author_mm_user_id AND c.source_post_id=i.post_id)
          OR EXISTS (SELECT 1 FROM dev_mm_dialogue_choices d JOIN dev_mm_clarifications c ON c.id=d.clarification_id
           WHERE d.workspace_id=i.workspace_id AND d.project_id=i.project_id AND d.author_mm_user_id=i.author_mm_user_id
             AND d.source_post_id=i.post_id AND d.created_at>clock_timestamp()-interval '7 days'
             AND c.workspace_id=d.workspace_id AND c.project_id=d.project_id AND c.author_mm_user_id=d.author_mm_user_id
             AND c.source_post_id=d.source_post_id AND c.principal_id=d.principal_id AND c.selected_binding_id=d.binding_id
             AND c.state='RESOLVED' AND c.response_state='SENT'))
         FOR SHARE OF i`,
        [...scope, postId, authorId, allowPublic],
      ) as unknown[];
      return rows.length === 1;
    });
  }

  async threadChoice(lease: DevMmPollLease, postId: string, authorId: string, principalId: string): Promise<
    | { state: "NONE" | "UNAVAILABLE" }
    | { state: "SELECTED"; choice: DevMmDialogueChoice }
  > {
    if (!mmId.test(postId) || !mmId.test(authorId) || !uuid.test(principalId))
      throw new Error("DEV_MM_POLL_INPUT_INVALID");
    return await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const authority = await currentDevMmPollReadAuthority(manager, this.env, authorId);
      if (authority.state !== "ALLOWED" || authority.principalId !== principalId) return { state: "UNAVAILABLE" };
      const rows = (await manager.query(
        `SELECT c.id::text AS clarification_id,d.binding_id::text,d.connection_id::text,d.login_digest
         FROM dev_mm_clarifications c
         LEFT JOIN dev_mm_dialogue_choices d ON d.clarification_id=c.id AND d.workspace_id=c.workspace_id
           AND d.project_id=c.project_id AND d.author_mm_user_id=c.author_mm_user_id AND d.source_post_id=c.source_post_id
           AND d.principal_id=$5 AND d.principal_id=c.principal_id AND d.binding_id=c.selected_binding_id
           AND c.state='RESOLVED' AND c.response_state='SENT' AND d.created_at>clock_timestamp()-interval '7 days'
         WHERE c.workspace_id=$1 AND c.project_id=$2 AND c.author_mm_user_id=$3 AND c.source_post_id=$4
         ORDER BY c.created_at DESC LIMIT 1 FOR SHARE OF c`,
        [devQaWorkspaceId, devQaProjectId, authorId, postId, principalId],
      )) as { clarification_id: string; binding_id: string | null; connection_id: string | null; login_digest: string | null }[];
      if (!rows.length) return { state: "NONE" };
      const row = rows[0]!;
      if (!row.binding_id || !row.connection_id || !row.login_digest || !uuid.test(row.binding_id) || !uuid.test(row.connection_id) || !/^sha256:[a-f0-9]{64}$/u.test(row.login_digest))
        return { state: "UNAVAILABLE" };
      return { state: "SELECTED", choice: { bindingId: row.binding_id, connectionId: row.connection_id, loginDigest: row.login_digest } };
    });
  }

  async finish(
    lease: DevMmPollLease,
    postId: string,
    reason: "INPUT_UNAVAILABLE" | "DENIED" | "DELIVERED" | "AMBIGUOUS",
  ): Promise<void> {
    if (
      !mmId.test(postId) ||
      !["INPUT_UNAVAILABLE", "DENIED", "DELIVERED", "AMBIGUOUS"].includes(reason)
    )
      throw new Error("DEV_MM_POLL_INPUT_INVALID");
    await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const rows = returned(
        await manager.query(
          `UPDATE dev_mm_poll_inbox SET
         dm_state=CASE WHEN dm_state='IN_FLIGHT' THEN 'UNKNOWN' WHEN dm_state='NOT_STARTED' THEN 'SKIPPED' ELSE dm_state END,
         thread_state=CASE WHEN thread_state='IN_FLIGHT' THEN 'UNKNOWN' WHEN thread_state='NOT_STARTED' THEN 'SKIPPED' ELSE thread_state END,
         processing_state=CASE WHEN $6='INPUT_UNAVAILABLE' THEN 'INPUT_UNAVAILABLE' ELSE 'FINISHED' END,
         processing_fence=NULL,result_code=$6,updated_at=clock_timestamp()
         WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3 AND post_id=$4 AND processing_state='PROCESSING' AND processing_fence=$5
           AND ($6 NOT IN ('INPUT_UNAVAILABLE','DENIED') OR dm_state='NOT_STARTED')
           AND ($6 <> 'DELIVERED' OR (dm_state IN ('SENT','SKIPPED') AND thread_state='SENT'))
           AND ($6 <> 'AMBIGUOUS' OR dm_state IN ('IN_FLIGHT','UNKNOWN','SENT') OR (dm_state='SKIPPED' AND thread_state IN ('IN_FLIGHT','UNKNOWN','SENT'))) RETURNING 1`,
          [...scope, postId, lease.fence, reason],
        ),
      );
      if (rows.length !== 1) throw new Error("DEV_MM_POLL_STATE_CONFLICT");
    });
  }

  async reserveDm(lease: DevMmPollLease, postId: string, bound: boolean): Promise<boolean> {
    if (!mmId.test(postId)) throw new Error("DEV_MM_POLL_INPUT_INVALID");
    return await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const rows = returned(
        await manager.query(
          `UPDATE dev_mm_poll_inbox AS target SET dm_state='IN_FLIGHT',dm_attempted_at=clock_timestamp(),updated_at=clock_timestamp()
           WHERE target.workspace_id=$1 AND target.project_id=$2 AND target.channel_id=$3 AND target.post_id=$4
             AND target.processing_state='PROCESSING' AND target.processing_fence=$5 AND target.dm_state='NOT_STARTED'
             AND NOT EXISTS (
               SELECT 1 FROM dev_mm_poll_inbox AS prior
               WHERE prior.workspace_id=target.workspace_id AND prior.project_id=target.project_id
                 AND prior.channel_id=target.channel_id AND prior.author_mm_user_id=target.author_mm_user_id
                 AND (prior.dm_attempted_at>clock_timestamp()-($6::integer * interval '1 second')
                   OR (prior.dm_state='SKIPPED' AND prior.thread_state IN ('IN_FLIGHT','SENT','UNKNOWN') AND prior.updated_at>clock_timestamp()-($6::integer * interval '1 second')))
             )
             AND NOT EXISTS (SELECT 1 FROM dev_mm_direct_inbox AS direct WHERE direct.workspace_id=target.workspace_id
               AND direct.project_id=target.project_id AND direct.author_mm_user_id=target.author_mm_user_id
               AND direct.delivery_attempted_at>clock_timestamp()-($6::integer * interval '1 second')) RETURNING 1`,
          [...scope, postId, lease.fence, bound ? devMmPollBoundRateSeconds : 600],
        ),
      );
      return rows.length === 1;
    });
  }

  async reservePublic(lease: DevMmPollLease, postId: string): Promise<boolean> {
    if (!mmId.test(postId)) throw new Error("DEV_MM_POLL_INPUT_INVALID");
    return await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const rows = returned(
        await manager.query(
          `UPDATE dev_mm_poll_inbox AS target SET dm_state='SKIPPED',thread_state='IN_FLIGHT',updated_at=clock_timestamp()
         WHERE target.workspace_id=$1 AND target.project_id=$2 AND target.channel_id=$3 AND target.post_id=$4
           AND target.processing_state='PROCESSING' AND target.processing_fence=$5 AND target.dm_state='NOT_STARTED' AND target.thread_state='NOT_STARTED'
           AND NOT EXISTS (SELECT 1 FROM dev_mm_poll_inbox AS prior
             WHERE prior.workspace_id=target.workspace_id AND prior.project_id=target.project_id AND prior.channel_id=target.channel_id
               AND prior.author_mm_user_id=target.author_mm_user_id AND
               (prior.dm_attempted_at>clock_timestamp()-($6::integer * interval '1 second') OR
                (prior.dm_state='SKIPPED' AND prior.thread_state IN ('IN_FLIGHT','SENT','UNKNOWN') AND prior.updated_at>clock_timestamp()-($6::integer * interval '1 second'))))
           AND NOT EXISTS (SELECT 1 FROM dev_mm_direct_inbox AS direct WHERE direct.workspace_id=target.workspace_id
             AND direct.project_id=target.project_id AND direct.author_mm_user_id=target.author_mm_user_id
             AND direct.delivery_attempted_at>clock_timestamp()-($6::integer * interval '1 second')) RETURNING 1`,
          [...scope, postId, lease.fence, devMmPollBoundRateSeconds],
        ),
      );
      return rows.length === 1;
    });
  }

  async recordDm(lease: DevMmPollLease, postId: string, result: "SENT" | "UNKNOWN"): Promise<void> {
    if (!mmId.test(postId) || (result !== "SENT" && result !== "UNKNOWN"))
      throw new Error("DEV_MM_POLL_INPUT_INVALID");
    await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const rows = returned(
        await manager.query(
          "UPDATE dev_mm_poll_inbox SET dm_state=$6,updated_at=clock_timestamp() WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3 AND post_id=$4 AND processing_state='PROCESSING' AND processing_fence=$5 AND dm_state='IN_FLIGHT' RETURNING 1",
          [...scope, postId, lease.fence, result],
        ),
      );
      if (rows.length !== 1) throw new Error("DEV_MM_POLL_STATE_CONFLICT");
    });
  }

  async recordClarificationDm(
    lease: DevMmPollLease,
    input: Readonly<{
      postId: string;
      authorId: string;
      principalId: string;
      clarificationId: string;
      channelId: string;
      promptPostId: string;
    }>,
  ): Promise<void> {
    if (
      !mmId.test(input.postId) ||
      !mmId.test(input.authorId) ||
      !uuid.test(input.principalId) ||
      !uuid.test(input.clarificationId) ||
      !mmId.test(input.channelId) ||
      input.channelId === devMattermostChannelId ||
      !mmId.test(input.promptPostId)
    )
      throw new Error("DEV_MM_POLL_INPUT_INVALID");
    await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const authority = await currentDevMmPollReadAuthority(manager, this.env, input.authorId);
      if (authority.state !== "ALLOWED" || authority.principalId !== input.principalId)
        throw new Error("DEV_MM_POLL_AUTH_DENIED");
      const rows = returned(
        await manager.query(
          `UPDATE dev_mm_clarifications c SET dm_channel_id=$8,prompt_post_id=$9,updated_at=clock_timestamp()
           FROM dev_mm_poll_inbox i
           WHERE c.workspace_id=$1 AND c.project_id=$2 AND c.source_post_id=$4
             AND c.id=$6 AND c.author_mm_user_id=$7 AND c.principal_id=$10
             AND c.state='PENDING' AND c.expires_at>clock_timestamp()
             AND c.dm_channel_id IS NULL AND c.prompt_post_id IS NULL
             AND i.workspace_id=c.workspace_id AND i.project_id=c.project_id
             AND i.channel_id=$3 AND i.post_id=c.source_post_id AND i.author_mm_user_id=c.author_mm_user_id
             AND i.processing_state='PROCESSING' AND i.processing_fence=$5 AND i.dm_state='IN_FLIGHT'
           RETURNING c.id`,
          [
            ...scope,
            input.postId,
            lease.fence,
            input.clarificationId,
            input.authorId,
            input.channelId,
            input.promptPostId,
            input.principalId,
          ],
        ),
      );
      if (rows.length !== 1) throw new Error("DEV_MM_POLL_STATE_CONFLICT");
      const recorded = returned(
        await manager.query(
          "UPDATE dev_mm_poll_inbox SET dm_state='SENT',updated_at=clock_timestamp() WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3 AND post_id=$4 AND author_mm_user_id=$6 AND processing_state='PROCESSING' AND processing_fence=$5 AND dm_state='IN_FLIGHT' RETURNING 1",
          [...scope, input.postId, lease.fence, input.authorId],
        ),
      );
      if (recorded.length !== 1) throw new Error("DEV_MM_POLL_STATE_CONFLICT");
    });
  }

  async reserveClarificationResponse(
    lease: DevMmPollLease,
    input: Readonly<{
      clarificationId: string;
      principalId: string;
      authorId: string;
      channelId: string;
      promptPostId: string;
      bindingId: string;
      replyPostId: string;
      live?: true;
    }>,
  ): Promise<boolean> {
    if (
      !uuid.test(input.clarificationId) ||
      !uuid.test(input.principalId) ||
      !uuid.test(input.bindingId) ||
      !mmId.test(input.authorId) ||
      !mmId.test(input.channelId) ||
      !mmId.test(input.promptPostId) ||
      !mmId.test(input.replyPostId)
    )
      throw new Error("DEV_MM_POLL_INPUT_INVALID");
    return await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      if (input.live) {
        const candidate = await resolveDevMmLiveClarificationChoice(manager, this.env, {
          ...input, state: "PROCESSING", responseState: "NOT_STARTED",
        });
        if (!candidate) return false;
      } else {
        const rows = (await manager.query(
        `SELECT w.classification_key FROM external_principal_bindings e
         JOIN operational_bindings b ON b.workspace_id=e.workspace_id AND b.connection_header_id=e.connection_header_id
         JOIN operational_projection_revisions p ON (p.workspace_id,p.project_id,p.id)=(b.workspace_id,b.project_id,b.current_projection_revision_id)
         JOIN work_items w ON (w.workspace_id,w.project_id,w.id)=(b.workspace_id,b.project_id,b.work_item_id)
         WHERE e.workspace_id=$1 AND b.project_id=$2 AND e.id=$3
           AND e.provider_namespace='jira.local' AND e.external_principal_kind='EXTERNAL_HUMAN'
           AND e.state='VERIFIED' AND e.revoked_at IS NULL AND e.verified_at IS NOT NULL
           AND e.verification_evidence_hash ~ '^sha256:[0-9a-f]{64}$'
           AND b.adapter_family='jira-dc-10-v2' AND b.external_entity_type='REQUEST'
           AND w.classification_key IN ('PUBLIC','INTERNAL')
           AND p.authority_snapshot->'assignee'->>'externalPrincipalId'=e.external_principal_id
         ORDER BY b.id LIMIT 501 FOR SHARE OF e,b,p,w`,
        [devQaWorkspaceId, devQaProjectId, input.bindingId],
        )) as { classification_key: string }[];
        if (rows.length < 1 || rows.length > 500) return false;
        const authority = await currentDevMmPollReadAuthority(
          manager,
          this.env,
          input.authorId,
          [...new Set(rows.map((row) => row.classification_key))],
        );
        if (authority.state !== "ALLOWED" || authority.principalId !== input.principalId) return false;
      }
      const reserved = returned(
        await manager.query(
          `UPDATE dev_mm_clarifications SET response_state='IN_FLIGHT',updated_at=clock_timestamp()
           WHERE workspace_id=$1 AND project_id=$2 AND id=$3 AND principal_id=$4 AND author_mm_user_id=$5
             AND dm_channel_id=$6 AND prompt_post_id=$7 AND selected_binding_id=$8 AND reply_post_id=$9
             AND state='PROCESSING' AND response_state='NOT_STARTED' AND expires_at>clock_timestamp()
             AND (candidate_snapshots IS NOT NULL)=$10
           RETURNING id`,
          [devQaWorkspaceId, devQaProjectId, input.clarificationId, input.principalId, input.authorId,
            input.channelId, input.promptPostId, input.bindingId, input.replyPostId, input.live === true],
        ),
      );
      return reserved.length === 1;
    });
  }

  async finishClarificationResponse(
    lease: DevMmPollLease,
    clarificationId: string,
    result: "SENT" | "UNKNOWN",
    directBotPostId?: string,
  ): Promise<void> {
    if (!uuid.test(clarificationId) || (result !== "SENT" && result !== "UNKNOWN") ||
      (directBotPostId !== undefined && (result !== "SENT" || !mmId.test(directBotPostId))))
      throw new Error("DEV_MM_POLL_INPUT_INVALID");
    await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      if (result === "SENT") {
        const candidates = (await manager.query(
          `SELECT c.workspace_id,c.project_id,c.author_mm_user_id,c.principal_id,c.source_post_id,
             c.selected_binding_id,choice.value->>'connectionId' AS connection_id,choice.value->>'login' AS login
           FROM dev_mm_clarifications c
           CROSS JOIN LATERAL jsonb_array_elements(c.candidate_snapshots) WITH ORDINALITY AS choice(value,ordinality)
           WHERE c.workspace_id=$1 AND c.project_id=$2 AND c.id=$3 AND c.state='PROCESSING'
             AND c.response_state='IN_FLIGHT' AND c.selected_binding_id=c.candidate_binding_ids[choice.ordinality::integer]
             AND choice.value->>'bindingId'=c.selected_binding_id::text FOR UPDATE OF c`,
          [devQaWorkspaceId, devQaProjectId, clarificationId],
        )) as { workspace_id: string; project_id: string; author_mm_user_id: string; principal_id: string; source_post_id: string; selected_binding_id: string; connection_id: string; login: string }[];
        if (candidates.length > 1) throw new Error("DEV_MM_DIALOGUE_CHOICE_INVALID");
        const candidate = candidates[0];
        if (candidate) {
          if (!uuid.test(candidate.selected_binding_id) || !uuid.test(candidate.connection_id) || !/^[a-z0-9][a-z0-9._-]{0,127}$/iu.test(candidate.login))
            throw new Error("DEV_MM_DIALOGUE_CHOICE_INVALID");
          await manager.query(
            `INSERT INTO dev_mm_dialogue_choices(workspace_id,project_id,author_mm_user_id,principal_id,source_post_id,clarification_id,binding_id,connection_id,login_digest)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
             ON CONFLICT (workspace_id,project_id,author_mm_user_id,source_post_id) DO UPDATE SET
               principal_id=EXCLUDED.principal_id,clarification_id=EXCLUDED.clarification_id,binding_id=EXCLUDED.binding_id,
               connection_id=EXCLUDED.connection_id,login_digest=EXCLUDED.login_digest,created_at=clock_timestamp()`,
            [candidate.workspace_id, candidate.project_id, candidate.author_mm_user_id, candidate.principal_id, candidate.source_post_id, clarificationId, candidate.selected_binding_id, candidate.connection_id, devMmDialogueLoginDigest(candidate.connection_id, candidate.login)],
          );
        }
      }
      const rows = returned(
        await manager.query(
          `UPDATE dev_mm_clarifications SET state='RESOLVED',response_state=$4,candidate_snapshots=NULL,updated_at=clock_timestamp()
           WHERE workspace_id=$1 AND project_id=$2 AND id=$3 AND state='PROCESSING' AND response_state='IN_FLIGHT'
           RETURNING id`,
          [devQaWorkspaceId, devQaProjectId, clarificationId, result],
        ),
      );
      if (rows.length !== 1) throw new Error("DEV_MM_POLL_STATE_CONFLICT");
      if (directBotPostId) {
        await manager.query(
          `INSERT INTO dev_mm_direct_origins(workspace_id,project_id,channel_id,author_mm_user_id,principal_id,bot_post_id,source_post_id,source_kind)
           SELECT c.workspace_id,c.project_id,c.dm_channel_id,c.author_mm_user_id,c.principal_id,$4,c.source_post_id,'PUBLIC'
           FROM dev_mm_clarifications c JOIN dev_mm_direct_channels d ON d.workspace_id=c.workspace_id
             AND d.project_id=c.project_id AND d.channel_id=c.dm_channel_id AND d.author_mm_user_id=c.author_mm_user_id
             AND d.principal_id=c.principal_id AND d.polling_state='ACTIVE'
           JOIN dev_mm_poll_inbox i ON i.workspace_id=c.workspace_id AND i.project_id=c.project_id AND i.channel_id=$5
             AND i.post_id=c.source_post_id AND i.author_mm_user_id=c.author_mm_user_id
             AND i.processing_state='FINISHED' AND i.result_code='DELIVERED' AND i.dm_state='SENT' AND i.thread_state='SENT'
           WHERE c.workspace_id=$1 AND c.project_id=$2 AND c.id=$3 AND c.state='RESOLVED' AND c.response_state='SENT'
           ON CONFLICT (workspace_id,project_id,channel_id,bot_post_id) DO UPDATE SET source_post_id=
             CASE WHEN dev_mm_direct_origins.source_post_id=EXCLUDED.source_post_id
               AND dev_mm_direct_origins.author_mm_user_id=EXCLUDED.author_mm_user_id
               AND dev_mm_direct_origins.principal_id=EXCLUDED.principal_id AND dev_mm_direct_origins.source_kind='PUBLIC'
             THEN dev_mm_direct_origins.source_post_id ELSE NULL END`,
          [devQaWorkspaceId, devQaProjectId, clarificationId, directBotPostId, devMattermostChannelId],
        );
      }
    });
  }

  async clarificationResponseAllowed(
    lease: DevMmPollLease,
    input: Readonly<{
      clarificationId: string;
      principalId: string;
      authorId: string;
      channelId: string;
      promptPostId: string;
      bindingId: string;
      replyPostId: string;
      live?: true;
    }>,
    expectedText: string,
  ): Promise<boolean> {
    if (
      !uuid.test(input.clarificationId) || !uuid.test(input.principalId) ||
      !uuid.test(input.bindingId) || !mmId.test(input.authorId) || !mmId.test(input.channelId) ||
      !mmId.test(input.promptPostId) || !mmId.test(input.replyPostId) ||
      !expectedText || expectedText.length > 4096
    )
      throw new Error("DEV_MM_POLL_INPUT_INVALID");
    return await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const rows = (await manager.query(
        `SELECT request_kind FROM dev_mm_clarifications
         WHERE workspace_id=$1 AND project_id=$2 AND id=$3 AND principal_id=$4 AND author_mm_user_id=$5
           AND dm_channel_id=$6 AND prompt_post_id=$7 AND selected_binding_id=$8 AND reply_post_id=$9
           AND state='PROCESSING' AND response_state='IN_FLIGHT' AND expires_at>clock_timestamp()
           AND (candidate_snapshots IS NOT NULL)=$10 FOR SHARE`,
        [devQaWorkspaceId, devQaProjectId, input.clarificationId, input.principalId, input.authorId,
          input.channelId, input.promptPostId, input.bindingId, input.replyPostId, input.live === true],
      )) as { request_kind: "ASSIGNED_COUNT" | "ASSIGNED_LIST" }[];
      if (rows.length !== 1) return false;
      if (input.live) {
        const candidate = await resolveDevMmLiveClarificationChoice(manager, this.env, {
          ...input, state: "PROCESSING", responseState: "IN_FLIGHT",
        });
        return candidate !== null;
      }
      const answer = await answerDevMmPollRequest(manager, this.env, input.authorId, "", {
        kind: "ASSIGNED_TASKS",
        target: "JIRA_BINDING",
        bindingId: input.bindingId,
        count: rows[0]!.request_kind === "ASSIGNED_COUNT",
      }, input.principalId);
      return answer.state === "ANSWER" && answer.text === expectedText;
    });
  }

  async recoverClarifications(lease: DevMmPollLease): Promise<void> {
    await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      await manager.query(
        `UPDATE dev_mm_clarifications SET state='RESOLVED',response_state='UNKNOWN',candidate_snapshots=NULL,updated_at=clock_timestamp()
         WHERE workspace_id=$1 AND project_id=$2 AND state='PROCESSING' AND response_state='IN_FLIGHT'`,
        [devQaWorkspaceId, devQaProjectId],
      );
      await manager.query(
        `UPDATE dev_mm_clarifications SET state='EXPIRED',candidate_snapshots=NULL,updated_at=clock_timestamp()
         WHERE workspace_id=$1 AND project_id=$2 AND state IN ('PENDING','PROCESSING')
           AND response_state='NOT_STARTED' AND expires_at<=clock_timestamp()`,
        [devQaWorkspaceId, devQaProjectId],
      );
      await manager.query(
        `DELETE FROM dev_mm_clarifications WHERE id IN (
           SELECT id FROM dev_mm_clarifications WHERE workspace_id=$1 AND project_id=$2
             AND state IN ('RESOLVED','EXPIRED','CANCELLED') AND updated_at<clock_timestamp()-interval '7 days'
           ORDER BY updated_at LIMIT 100
         )`,
        [devQaWorkspaceId, devQaProjectId],
      );
    });
  }

  async nextClarification(lease: DevMmPollLease): Promise<DevMmPollClarification | null> {
    return await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const rows = returned<{
        id: string;
        principal_id: string;
        author_mm_user_id: string;
        dm_channel_id: string;
        prompt_post_id: string;
        candidate_binding_ids: string[];
        request_kind: "ASSIGNED_COUNT" | "ASSIGNED_LIST";
        state: "PENDING" | "PROCESSING";
        selected_binding_id: string | null;
        reply_post_id: string | null;
        live: boolean;
      }>(await manager.query(
        `UPDATE dev_mm_clarifications SET checked_at=clock_timestamp()
         WHERE id=(SELECT id FROM dev_mm_clarifications
           WHERE workspace_id=$1 AND project_id=$2 AND state IN ('PENDING','PROCESSING')
             AND response_state='NOT_STARTED' AND expires_at>clock_timestamp()
             AND dm_channel_id IS NOT NULL AND prompt_post_id IS NOT NULL
             AND (checked_at IS NULL OR checked_at<clock_timestamp()-interval '15 seconds')
           ORDER BY checked_at ASC NULLS FIRST,id
           LIMIT 1 FOR UPDATE SKIP LOCKED)
         RETURNING id,principal_id,author_mm_user_id,dm_channel_id,prompt_post_id,candidate_binding_ids,
                   request_kind,state,selected_binding_id,reply_post_id,(candidate_snapshots IS NOT NULL) AS live`,
        [devQaWorkspaceId, devQaProjectId],
      ));
      if (!rows.length) return null;
      const row = rows[0]!;
      return {
        clarificationId: row.id,
        principalId: row.principal_id,
        authorId: row.author_mm_user_id,
        channelId: row.dm_channel_id,
        promptPostId: row.prompt_post_id,
        candidateBindingIds: row.candidate_binding_ids,
        kind: row.request_kind,
        state: row.state,
        bindingId: row.selected_binding_id,
        replyPostId: row.reply_post_id,
        ...(row.live ? { live: true as const } : {}),
      };
    });
  }

  async reserveThread(lease: DevMmPollLease, postId: string): Promise<boolean> {
    if (!mmId.test(postId)) throw new Error("DEV_MM_POLL_INPUT_INVALID");
    return await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const rows = returned(
        await manager.query(
          "UPDATE dev_mm_poll_inbox SET thread_state='IN_FLIGHT',updated_at=clock_timestamp() WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3 AND post_id=$4 AND processing_state='PROCESSING' AND processing_fence=$5 AND dm_state='SENT' AND thread_state='NOT_STARTED' RETURNING 1",
          [...scope, postId, lease.fence],
        ),
      );
      return rows.length === 1;
    });
  }

  async recordThread(
    lease: DevMmPollLease,
    postId: string,
    result: "SENT" | "UNKNOWN",
  ): Promise<void> {
    if (!mmId.test(postId) || (result !== "SENT" && result !== "UNKNOWN"))
      throw new Error("DEV_MM_POLL_INPUT_INVALID");
    await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      const rows = returned(
        await manager.query(
          "UPDATE dev_mm_poll_inbox SET thread_state=$6,updated_at=clock_timestamp() WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3 AND post_id=$4 AND processing_state='PROCESSING' AND processing_fence=$5 AND dm_state IN ('SENT','SKIPPED') AND thread_state='IN_FLIGHT' RETURNING 1",
          [...scope, postId, lease.fence, result],
        ),
      );
      if (rows.length !== 1) throw new Error("DEV_MM_POLL_STATE_CONFLICT");
    });
  }

  async cleanup(lease: DevMmPollLease): Promise<number> {
    return await this.source.transaction(async (manager) => {
      await this.assertLease(manager, lease);
      if (this.env.AWP_DEV_MM_JIRA_CREATE_ENABLED === "true") await manager.query(
        "DELETE FROM dev_mm_create_thread_sessions WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3 AND expires_at<=clock_timestamp()",
        scope,
      );
      const rows = returned(
        await manager.query(
          "DELETE FROM dev_mm_poll_inbox WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3 AND processing_state IN ('FINISHED','INPUT_UNAVAILABLE') AND created_at<clock_timestamp()-interval '7 days' AND updated_at<clock_timestamp()-interval '7 days' AND post_id IS DISTINCT FROM (SELECT anchor_post_id FROM dev_mm_poll_cursors WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3) RETURNING post_id",
          scope,
        ),
      );
      return rows.length;
    });
  }
}
