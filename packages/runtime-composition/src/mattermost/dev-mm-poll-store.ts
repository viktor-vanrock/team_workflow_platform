import type { DataSource, EntityManager } from "typeorm";

import { devQaProjectId, devQaWorkspaceId } from "../pilot/dev-qa-config.ts";
import { devMattermostChannelId } from "./dev-mattermost-policy.ts";
import { devMmPollBoundRateSeconds, devMmPollingEnabled } from "./dev-mm-poll-policy.ts";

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

  private async assertLease(manager: EntityManager, lease: DevMmPollLease): Promise<void> {
    this.assertEnabled();
    const rows = (await manager.query(
      "SELECT 1 FROM dev_mm_poll_cursors WHERE workspace_id=$1 AND project_id=$2 AND channel_id=$3 AND lease_owner=$4 AND fence=$5 AND lease_until>clock_timestamp() AND polling_state='ACTIVE' FOR UPDATE",
      [...scope, lease.owner, lease.fence],
    )) as unknown[];
    if (rows.length !== 1) throw new Error("DEV_MM_POLL_LEASE_LOST");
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
             ) RETURNING 1`,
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
                (prior.dm_state='SKIPPED' AND prior.thread_state IN ('IN_FLIGHT','SENT','UNKNOWN') AND prior.updated_at>clock_timestamp()-($6::integer * interval '1 second')))) RETURNING 1`,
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
