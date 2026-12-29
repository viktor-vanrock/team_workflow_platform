import { createHash, randomUUID } from "node:crypto";

import type { DataSource, EntityManager } from "typeorm";

import { renderDevMmCreatePreview } from "./dev-mm-create-preview.ts";

type Scope = Readonly<{
  workspaceId: string;
  projectId: string;
  principalId: string;
  authorId: string;
}>;
type ConfirmationProof = Readonly<{
  channelId: string;
  previewPostId: string;
  previewDigest: string;
  confirmationPostId: string;
}>;

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;
const mmId = /^[a-z0-9]{26}$/u;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const returned = <T>(value: unknown): T[] =>
  (Array.isArray(value) && Array.isArray(value[0]) ? value[0] : value) as T[];

export class DevMmCreateDraftStore {
  constructor(
    private readonly source: DataSource,
    private readonly scope: Scope,
    private readonly authorize: (manager: EntityManager) => Promise<boolean>,
    private readonly verify: {
      preview: (scope: Scope, proof: Omit<ConfirmationProof, "confirmationPostId">) => Promise<boolean>;
      confirmation: (scope: Scope, proof: ConfirmationProof) => Promise<boolean>;
    },
  ) {
    if (!uuid.test(scope.workspaceId) || !uuid.test(scope.projectId) || !uuid.test(scope.principalId) ||
      !mmId.test(scope.authorId)) throw new Error("DEV_MM_CREATE_DRAFT_INPUT_INVALID");
  }

  private async allowed(manager: EntityManager) {
    if (!(await this.authorize(manager))) throw new Error("DEV_MM_CREATE_DRAFT_ACCESS_DENIED");
  }

  private parameters(draftId: string) {
    if (!uuid.test(draftId)) throw new Error("DEV_MM_CREATE_DRAFT_INPUT_INVALID");
    return [draftId, this.scope.workspaceId, this.scope.projectId, this.scope.principalId, this.scope.authorId];
  }

  async prepare(input: { channelId: string; sourcePostId: string; draft: Record<string, unknown>; expiresAt: Date }) {
    if (!mmId.test(input.channelId) || !mmId.test(input.sourcePostId) || !input.draft ||
      typeof input.draft !== "object" || Array.isArray(input.draft) ||
      !(input.expiresAt instanceof Date) || !Number.isFinite(input.expiresAt.getTime()))
      throw new Error("DEV_MM_CREATE_DRAFT_INPUT_INVALID");
    let json: string;
    try { json = JSON.stringify(input.draft); }
    catch { throw new Error("DEV_MM_CREATE_DRAFT_INPUT_INVALID"); }
    if (Buffer.byteLength(json, "utf8") > 32000) throw new Error("DEV_MM_CREATE_DRAFT_INPUT_INVALID");
    renderDevMmCreatePreview(JSON.parse(json) as unknown);
    const digest = hash(json);
    return await this.source.transaction(async (manager) => {
      await this.allowed(manager);
      const rows = await manager.query(`INSERT INTO dev_mm_create_drafts
        (id,workspace_id,project_id,principal_id,author_mm_user_id,channel_id,source_post_id,draft,draft_digest,state,expires_at)
        SELECT $1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,'PREPARED',$10
        WHERE $10::timestamptz>clock_timestamp()
        ON CONFLICT(workspace_id,project_id,author_mm_user_id,source_post_id) DO NOTHING RETURNING id`,
      [randomUUID(), this.scope.workspaceId, this.scope.projectId, this.scope.principalId, this.scope.authorId,
        input.channelId, input.sourcePostId, json, digest, input.expiresAt]) as { id: string }[];
      if (!rows.length) {
        const existing = await manager.query(`SELECT id,draft_digest,channel_id,principal_id FROM dev_mm_create_drafts
          WHERE workspace_id=$1 AND project_id=$2 AND author_mm_user_id=$3 AND source_post_id=$4`,
        [this.scope.workspaceId, this.scope.projectId, this.scope.authorId, input.sourcePostId]) as
          { id: string; draft_digest: string; channel_id: string; principal_id: string }[];
        if (existing.length !== 1 || existing[0]!.draft_digest !== digest ||
          existing[0]!.channel_id !== input.channelId || existing[0]!.principal_id !== this.scope.principalId)
          throw new Error("DEV_MM_CREATE_DRAFT_CONFLICT");
        return { id: existing[0]!.id, digest, replayed: true };
      }
      return { id: rows[0]!.id, digest, replayed: false };
    });
  }

  async presented(input: { draftId: string; channelId: string; postId: string; preview: string }) {
    if (!mmId.test(input.channelId) || !mmId.test(input.postId) || typeof input.preview !== "string" ||
      !input.preview.trim() || input.preview.length > 16000) throw new Error("DEV_MM_CREATE_DRAFT_INPUT_INVALID");
    const params = this.parameters(input.draftId);
    const preview = await this.preview(input.draftId);
    if (preview === null || preview !== input.preview) throw new Error("DEV_MM_CREATE_PREVIEW_MISMATCH");
    const previewDigest = hash(input.preview);
    if (!(await this.verify.preview(this.scope, { channelId: input.channelId, previewPostId: input.postId, previewDigest })))
      throw new Error("DEV_MM_CREATE_PREVIEW_UNVERIFIED");
    return await this.transition(`UPDATE dev_mm_create_drafts SET state='PRESENTED',preview_channel_id=$6,
      preview_post_id=$7,preview_digest=$8,updated_at=clock_timestamp()
      WHERE id=$1 AND workspace_id=$2 AND project_id=$3 AND principal_id=$4 AND author_mm_user_id=$5
      AND channel_id=$6 AND state='PREPARED' AND expires_at>clock_timestamp() RETURNING id`,
    [...params, input.channelId, input.postId, previewDigest]);
  }

  async preview(draftId: string): Promise<string | null> {
    const params = this.parameters(draftId);
    return await this.source.transaction(async (manager) => {
      await this.allowed(manager);
      const rows = await manager.query(`SELECT draft FROM dev_mm_create_drafts
        WHERE id=$1 AND workspace_id=$2 AND project_id=$3 AND principal_id=$4 AND author_mm_user_id=$5
        AND state='PREPARED' AND expires_at>clock_timestamp()`, params) as { draft: unknown }[];
      return rows.length === 1 ? renderDevMmCreatePreview(rows[0]!.draft) : null;
    });
  }

  async findPresented(channelId: string, previewPostId: string): Promise<{ id: string; preview: string } | null> {
    if (!mmId.test(channelId) || !mmId.test(previewPostId)) throw new Error("DEV_MM_CREATE_DRAFT_INPUT_INVALID");
    return await this.source.transaction(async (manager) => {
      await this.allowed(manager);
      const rows = await manager.query(`SELECT id,draft,preview_digest FROM dev_mm_create_drafts
        WHERE workspace_id=$1 AND project_id=$2 AND principal_id=$3 AND author_mm_user_id=$4
        AND preview_channel_id=$5 AND preview_post_id=$6 AND state='PRESENTED'
        AND expires_at>clock_timestamp() LIMIT 2`,
      [this.scope.workspaceId, this.scope.projectId, this.scope.principalId, this.scope.authorId,
        channelId, previewPostId]) as { id: string; draft: unknown; preview_digest: string }[];
      if (rows.length !== 1) return null;
      const preview = renderDevMmCreatePreview(rows[0]!.draft);
      if (hash(preview) !== rows[0]!.preview_digest) throw new Error("DEV_MM_CREATE_PREVIEW_MISMATCH");
      return { id: rows[0]!.id, preview };
    });
  }

  async confirm(input: { draftId: string; channelId: string; previewPostId: string; preview: string; confirmationPostId: string }) {
    if (!mmId.test(input.channelId) || !mmId.test(input.previewPostId) || !mmId.test(input.confirmationPostId) ||
      typeof input.preview !== "string" || !input.preview.trim() || input.preview.length > 16000)
      throw new Error("DEV_MM_CREATE_DRAFT_INPUT_INVALID");
    const params = this.parameters(input.draftId);
    await this.source.transaction(async (manager) => await this.allowed(manager));
    const previewDigest = hash(input.preview);
    if (!(await this.verify.confirmation(this.scope, { channelId: input.channelId, previewPostId: input.previewPostId,
      previewDigest, confirmationPostId: input.confirmationPostId })))
      throw new Error("DEV_MM_CREATE_CONFIRMATION_UNVERIFIED");
    return await this.transition(`UPDATE dev_mm_create_drafts SET state='CONFIRMED',confirmation_post_id=$9,updated_at=clock_timestamp()
      WHERE id=$1 AND workspace_id=$2 AND project_id=$3 AND principal_id=$4 AND author_mm_user_id=$5
      AND preview_channel_id=$6 AND preview_post_id=$7 AND preview_digest=$8
      AND state='PRESENTED' AND expires_at>clock_timestamp() RETURNING id`,
    [...params, input.channelId, input.previewPostId, previewDigest, input.confirmationPostId]);
  }

  async confirmAndEnqueue(input: {
    draftId: string;
    channelId: string;
    previewPostId: string;
    preview: string;
    confirmationPostId: string;
    enqueue: (manager: EntityManager, draft: Record<string, unknown>) => Promise<void>;
  }): Promise<boolean> {
    if (!mmId.test(input.channelId) || !mmId.test(input.previewPostId) || !mmId.test(input.confirmationPostId) ||
      typeof input.preview !== "string" || !input.preview.trim() || input.preview.length > 16000 ||
      typeof input.enqueue !== "function") throw new Error("DEV_MM_CREATE_DRAFT_INPUT_INVALID");
    const params = this.parameters(input.draftId);
    await this.source.transaction(async (manager) => await this.allowed(manager));
    const previewDigest = hash(input.preview);
    if (!(await this.verify.confirmation(this.scope, { channelId: input.channelId, previewPostId: input.previewPostId,
      previewDigest, confirmationPostId: input.confirmationPostId })))
      throw new Error("DEV_MM_CREATE_CONFIRMATION_UNVERIFIED");
    return await this.source.transaction(async (manager) => {
      await this.allowed(manager);
      const rows = returned<{ draft: Record<string, unknown> }>(await manager.query(`UPDATE dev_mm_create_drafts
        SET state='CONFIRMED',confirmation_post_id=$9,updated_at=clock_timestamp()
        WHERE id=$1 AND workspace_id=$2 AND project_id=$3 AND principal_id=$4 AND author_mm_user_id=$5
        AND preview_channel_id=$6 AND preview_post_id=$7 AND preview_digest=$8
        AND state='PRESENTED' AND expires_at>clock_timestamp() RETURNING draft`,
      [...params, input.channelId, input.previewPostId, previewDigest, input.confirmationPostId]));
      if (rows.length !== 1) return false;
      await input.enqueue(manager, rows[0]!.draft);
      return true;
    });
  }

  async verifiedConfirmation(draftId: string): Promise<ConfirmationProof | null> {
    const params = this.parameters(draftId);
    const row = await this.source.transaction(async (manager) => {
      await this.allowed(manager);
      const rows = await manager.query(`SELECT preview_channel_id,preview_post_id,preview_digest,confirmation_post_id
        FROM dev_mm_create_drafts WHERE id=$1 AND workspace_id=$2 AND project_id=$3 AND principal_id=$4
        AND author_mm_user_id=$5 AND state='CONFIRMED' AND expires_at>clock_timestamp()`, params) as
        { preview_channel_id: string; preview_post_id: string; preview_digest: string; confirmation_post_id: string }[];
      return rows.length === 1 ? rows[0] : undefined;
    });
    if (!row) return null;
    const proof = { channelId: row.preview_channel_id, previewPostId: row.preview_post_id,
      previewDigest: row.preview_digest, confirmationPostId: row.confirmation_post_id };
    if (!(await this.verify.confirmation(this.scope, proof)))
      throw new Error("DEV_MM_CREATE_CONFIRMATION_UNVERIFIED");
    return proof;
  }

  async claim(draftId: string): Promise<Record<string, unknown> | null> {
    const params = this.parameters(draftId);
    const proof = await this.verifiedConfirmation(draftId);
    if (!proof) return null;
    return await this.source.transaction(async (manager) => {
      await this.allowed(manager);
      const rows = returned<{ draft: Record<string, unknown> }>(await manager.query(`UPDATE dev_mm_create_drafts
        SET state='DISPATCHING',updated_at=clock_timestamp()
        WHERE id=$1 AND workspace_id=$2 AND project_id=$3 AND principal_id=$4 AND author_mm_user_id=$5
        AND preview_channel_id=$6 AND preview_post_id=$7 AND preview_digest=$8 AND confirmation_post_id=$9
        AND state='CONFIRMED' AND expires_at>clock_timestamp() RETURNING draft`,
      [...params, proof.channelId, proof.previewPostId, proof.previewDigest, proof.confirmationPostId]));
      return rows.length === 1 ? rows[0]!.draft : null;
    });
  }

  async finish(draftId: string, result: { state: "NOT_SENT" } | { state: "AMBIGUOUS"; issueKey?: string } | { state: "CREATED"; issueKey: string }) {
    if (!result || !["NOT_SENT", "AMBIGUOUS", "CREATED"].includes(result.state) ||
      (result.state === "CREATED" && typeof result.issueKey !== "string") ||
      ("issueKey" in result && (typeof result.issueKey !== "string" ||
        !/^[A-Z][A-Z0-9_]{0,31}-[1-9][0-9]{0,15}$/u.test(result.issueKey))))
      throw new Error("DEV_MM_CREATE_DRAFT_INPUT_INVALID");
    const params = this.parameters(draftId);
    return await this.source.transaction(async (manager) => {
      const rows = returned<{ id: string }>(await manager.query(`UPDATE dev_mm_create_drafts
        SET state=$6,jira_issue_key=$7,updated_at=clock_timestamp()
        WHERE id=$1 AND workspace_id=$2 AND project_id=$3 AND principal_id=$4 AND author_mm_user_id=$5
        AND state='DISPATCHING' RETURNING id`, [...params, result.state, "issueKey" in result ? result.issueKey : null]));
      return rows.length === 1;
    });
  }

  private async transition(sql: string, params: unknown[]) {
    return await this.source.transaction(async (manager) => {
      await this.allowed(manager);
      const rows = returned<{ id: string }>(await manager.query(sql, params));
      return rows.length === 1;
    });
  }
}
