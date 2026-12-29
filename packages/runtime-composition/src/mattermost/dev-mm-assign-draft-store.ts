import { createHash, randomUUID } from "node:crypto";

import type { DataSource, EntityManager } from "typeorm";

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;
const mmId = /^[a-z0-9]{26}$/u;
const login = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const returned = <T>(value: unknown): T[] =>
  (Array.isArray(value) && Array.isArray(value[0]) ? value[0] : value) as T[];

export type DevMmAssignSnapshot = Readonly<{
  issueKey: string;
  summary: string;
  previousAssignee: string | null;
  nextPrincipalId: string;
  nextAssignee: string;
}>;
type Scope = Readonly<{
  workspaceId: string;
  projectId: string;
  principalId: string;
  authorId: string;
  channelId: string;
  rootId: string;
}>;
type Proof = Readonly<{ previewPostId: string; previewDigest: string; confirmationPostId: string }>;

function valid(snapshot: DevMmAssignSnapshot): boolean {
  return Boolean(
    snapshot &&
    typeof snapshot === "object" &&
    !Array.isArray(snapshot) &&
    Object.keys(snapshot).sort().join(",") ===
      "issueKey,nextAssignee,nextPrincipalId,previousAssignee,summary" &&
    typeof snapshot.issueKey === "string" &&
    /^RNDB2C-[1-9][0-9]{0,15}$/u.test(snapshot.issueKey) &&
    typeof snapshot.summary === "string" &&
    snapshot.summary.trim() &&
    snapshot.summary.length <= 1000 &&
    (snapshot.previousAssignee === null ||
      (typeof snapshot.previousAssignee === "string" && login.test(snapshot.previousAssignee))) &&
    typeof snapshot.nextPrincipalId === "string" &&
    uuid.test(snapshot.nextPrincipalId) &&
    typeof snapshot.nextAssignee === "string" &&
    login.test(snapshot.nextAssignee),
  );
}

export function renderDevMmAssignPreview(snapshot: DevMmAssignSnapshot): string {
  if (!valid(snapshot)) throw new Error("DEV_MM_ASSIGN_DRAFT_INVALID");
  const field = (value: string) => JSON.stringify(value).replaceAll("`", "\\u0060");
  return (
    `Проверьте изменение исполнителя:\n\`\`\`\nЗадача: ${field(snapshot.issueKey)}\nНазвание: ${field(snapshot.summary)}\n` +
    `Текущий исполнитель: ${field(snapshot.previousAssignee ?? "Без исполнителя")}\n` +
    `Новый исполнитель: ${field(snapshot.nextAssignee)}\n\`\`\`\nЧтобы подтвердить, напишите: «подтверждаю изменение исполнителя задачи».`
  );
}

export class DevMmAssignDraftStore {
  constructor(
    private readonly source: DataSource,
    private readonly scope: Scope,
    private readonly authorize: (manager: EntityManager) => Promise<boolean>,
    private readonly verify: {
      preview: (scope: Scope, proof: Omit<Proof, "confirmationPostId">) => Promise<boolean>;
      confirmation: (scope: Scope, proof: Proof) => Promise<boolean>;
    },
  ) {
    if (
      ![scope.workspaceId, scope.projectId, scope.principalId].every((value) => uuid.test(value)) ||
      ![scope.authorId, scope.channelId, scope.rootId].every((value) => mmId.test(value))
    )
      throw new Error("DEV_MM_ASSIGN_DRAFT_INPUT_INVALID");
  }

  private async allowed(manager: EntityManager) {
    if (!(await this.authorize(manager))) throw new Error("DEV_MM_ASSIGN_ACCESS_DENIED");
  }

  private params(id: string) {
    if (!uuid.test(id)) throw new Error("DEV_MM_ASSIGN_DRAFT_INPUT_INVALID");
    return [
      id,
      this.scope.workspaceId,
      this.scope.projectId,
      this.scope.principalId,
      this.scope.authorId,
      this.scope.channelId,
      this.scope.rootId,
    ];
  }

  async prepare(input: { sourcePostId: string; snapshot: DevMmAssignSnapshot; expiresAt: Date }) {
    if (
      !mmId.test(input.sourcePostId) ||
      !valid(input.snapshot) ||
      !(input.expiresAt instanceof Date) ||
      !Number.isFinite(input.expiresAt.getTime())
    )
      throw new Error("DEV_MM_ASSIGN_DRAFT_INPUT_INVALID");
    const snapshot = input.snapshot;
    return await this.source.transaction(async (manager) => {
      await this.allowed(manager);
      const rows = (await manager.query(
        `INSERT INTO dev_mm_assign_drafts
        (id,workspace_id,project_id,principal_id,author_mm_user_id,channel_id,root_post_id,source_post_id,
         issue_key,issue_summary,previous_assignee,next_principal_id,next_assignee,state,expires_at)
        SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'PREPARED',$14
        WHERE $14::timestamptz>clock_timestamp()
        ON CONFLICT(workspace_id,project_id,author_mm_user_id,source_post_id) DO NOTHING RETURNING id`,
        [
          randomUUID(),
          this.scope.workspaceId,
          this.scope.projectId,
          this.scope.principalId,
          this.scope.authorId,
          this.scope.channelId,
          this.scope.rootId,
          input.sourcePostId,
          snapshot.issueKey,
          snapshot.summary,
          snapshot.previousAssignee,
          snapshot.nextPrincipalId,
          snapshot.nextAssignee,
          input.expiresAt,
        ],
      )) as { id: string }[];
      if (rows.length === 1) return { id: rows[0]!.id, replayed: false };
      const existing = (await manager.query(
        `SELECT id,principal_id,channel_id,root_post_id,issue_key,issue_summary,
        previous_assignee,next_principal_id,next_assignee FROM dev_mm_assign_drafts
        WHERE workspace_id=$1 AND project_id=$2 AND author_mm_user_id=$3 AND source_post_id=$4`,
        [this.scope.workspaceId, this.scope.projectId, this.scope.authorId, input.sourcePostId],
      )) as {
        id: string;
        principal_id: string;
        channel_id: string;
        root_post_id: string;
        issue_key: string;
        issue_summary: string;
        previous_assignee: string | null;
        next_principal_id: string;
        next_assignee: string;
      }[];
      const row = existing[0];
      if (
        existing.length !== 1 ||
        !row ||
        row.principal_id !== this.scope.principalId ||
        row.channel_id !== this.scope.channelId ||
        row.root_post_id !== this.scope.rootId ||
        row.issue_key !== snapshot.issueKey ||
        row.issue_summary !== snapshot.summary ||
        row.previous_assignee !== snapshot.previousAssignee ||
        row.next_principal_id !== snapshot.nextPrincipalId ||
        row.next_assignee !== snapshot.nextAssignee
      )
        throw new Error("DEV_MM_ASSIGN_DRAFT_CONFLICT");
      return { id: row.id, replayed: true };
    });
  }

  async preview(id: string) {
    const params = this.params(id);
    return await this.source.transaction(async (manager) => {
      await this.allowed(manager);
      const rows = (await manager.query(
        `SELECT issue_key,issue_summary,previous_assignee,next_principal_id,next_assignee
        FROM dev_mm_assign_drafts WHERE id=$1 AND workspace_id=$2 AND project_id=$3 AND principal_id=$4
        AND author_mm_user_id=$5 AND channel_id=$6 AND root_post_id=$7 AND state='PREPARED'
        AND expires_at>clock_timestamp()`,
        params,
      )) as {
        issue_key: string;
        issue_summary: string;
        previous_assignee: string | null;
        next_principal_id: string;
        next_assignee: string;
      }[];
      const row = rows[0];
      return rows.length !== 1 || !row
        ? null
        : renderDevMmAssignPreview({
            issueKey: row.issue_key,
            summary: row.issue_summary,
            previousAssignee: row.previous_assignee,
            nextPrincipalId: row.next_principal_id,
            nextAssignee: row.next_assignee,
          });
    });
  }

  async presented(input: { id: string; postId: string; preview: string }) {
    if (
      !mmId.test(input.postId) ||
      typeof input.preview !== "string" ||
      input.preview !== (await this.preview(input.id))
    )
      throw new Error("DEV_MM_ASSIGN_PREVIEW_INVALID");
    const previewDigest = digest(input.preview);
    if (!(await this.verify.preview(this.scope, { previewPostId: input.postId, previewDigest })))
      throw new Error("DEV_MM_ASSIGN_PREVIEW_UNVERIFIED");
    return await this.transition(
      `UPDATE dev_mm_assign_drafts SET state='PRESENTED',preview_post_id=$8,
      preview_digest=$9,updated_at=clock_timestamp() WHERE id=$1 AND workspace_id=$2 AND project_id=$3 AND principal_id=$4
      AND author_mm_user_id=$5 AND channel_id=$6 AND root_post_id=$7 AND state='PREPARED'
      AND expires_at>clock_timestamp() RETURNING id`,
      [...this.params(input.id), input.postId, previewDigest],
    );
  }

  async findPresented(channelId: string, postId: string) {
    if (channelId !== this.scope.channelId || !mmId.test(postId)) return null;
    return await this.source.transaction(async (manager) => {
      await this.allowed(manager);
      const rows = (await manager.query(
        `SELECT id,issue_key,issue_summary,previous_assignee,next_principal_id,next_assignee,preview_digest
         FROM dev_mm_assign_drafts WHERE workspace_id=$1 AND project_id=$2 AND principal_id=$3
           AND author_mm_user_id=$4 AND channel_id=$5 AND root_post_id=$6 AND preview_post_id=$7
           AND state='PRESENTED' AND expires_at>clock_timestamp() LIMIT 2`,
        [
          this.scope.workspaceId,
          this.scope.projectId,
          this.scope.principalId,
          this.scope.authorId,
          channelId,
          this.scope.rootId,
          postId,
        ],
      )) as {
        id: string;
        issue_key: string;
        issue_summary: string;
        previous_assignee: string | null;
        next_principal_id: string;
        next_assignee: string;
        preview_digest: string;
      }[];
      if (rows.length !== 1) return null;
      const row = rows[0]!;
      const preview = renderDevMmAssignPreview({
        issueKey: row.issue_key,
        summary: row.issue_summary,
        previousAssignee: row.previous_assignee,
        nextPrincipalId: row.next_principal_id,
        nextAssignee: row.next_assignee,
      });
      return digest(preview) === row.preview_digest ? { id: row.id, preview } : null;
    });
  }

  async confirm(input: {
    id: string;
    previewPostId: string;
    preview: string;
    confirmationPostId: string;
    enqueue: (manager: EntityManager, snapshot: DevMmAssignSnapshot) => Promise<void>;
  }) {
    if (
      !mmId.test(input.previewPostId) ||
      !mmId.test(input.confirmationPostId) ||
      typeof input.preview !== "string" ||
      typeof input.enqueue !== "function" ||
      !input.preview.trim() ||
      input.preview.length > 4000
    )
      throw new Error("DEV_MM_ASSIGN_DRAFT_INPUT_INVALID");
    const proof = {
      previewPostId: input.previewPostId,
      previewDigest: digest(input.preview),
      confirmationPostId: input.confirmationPostId,
    };
    await this.source.transaction(async (manager) => await this.allowed(manager));
    if (!(await this.verify.confirmation(this.scope, proof)))
      throw new Error("DEV_MM_ASSIGN_CONFIRMATION_UNVERIFIED");
    return await this.source.transaction(async (manager) => {
      await this.allowed(manager);
      const rows = returned<{
        issue_key: string;
        issue_summary: string;
        previous_assignee: string | null;
        next_principal_id: string;
        next_assignee: string;
      }>(
        await manager.query(
          `UPDATE dev_mm_assign_drafts SET state='CONFIRMED',confirmation_post_id=$10,
      updated_at=clock_timestamp() WHERE id=$1 AND workspace_id=$2 AND project_id=$3 AND principal_id=$4
      AND author_mm_user_id=$5 AND channel_id=$6 AND root_post_id=$7 AND preview_post_id=$8 AND preview_digest=$9
      AND state='PRESENTED' AND expires_at>clock_timestamp()
      RETURNING issue_key,issue_summary,previous_assignee,next_principal_id,next_assignee`,
          [
            ...this.params(input.id),
            proof.previewPostId,
            proof.previewDigest,
            proof.confirmationPostId,
          ],
        ),
      );
      if (rows.length !== 1) return false;
      const row = rows[0]!;
      const snapshot = {
        issueKey: row.issue_key,
        summary: row.issue_summary,
        previousAssignee: row.previous_assignee,
        nextPrincipalId: row.next_principal_id,
        nextAssignee: row.next_assignee,
      };
      if (digest(renderDevMmAssignPreview(snapshot)) !== proof.previewDigest)
        throw new Error("DEV_MM_ASSIGN_PREVIEW_INVALID");
      await input.enqueue(manager, snapshot);
      return true;
    });
  }

  async claim(id: string): Promise<DevMmAssignSnapshot | null> {
    const params = this.params(id);
    const row = await this.source.transaction(async (manager) => {
      await this.allowed(manager);
      const rows = (await manager.query(
        `SELECT issue_key,issue_summary,previous_assignee,next_principal_id,
        next_assignee,preview_post_id,preview_digest,confirmation_post_id FROM dev_mm_assign_drafts
        WHERE id=$1 AND workspace_id=$2 AND project_id=$3 AND principal_id=$4 AND author_mm_user_id=$5
          AND channel_id=$6 AND root_post_id=$7 AND state='CONFIRMED' AND expires_at>clock_timestamp()`,
        params,
      )) as {
        issue_key: string;
        issue_summary: string;
        previous_assignee: string | null;
        next_principal_id: string;
        next_assignee: string;
        preview_post_id: string;
        preview_digest: string;
        confirmation_post_id: string;
      }[];
      return rows.length === 1 ? rows[0]! : null;
    });
    if (!row) return null;
    const snapshot = {
      issueKey: row.issue_key,
      summary: row.issue_summary,
      previousAssignee: row.previous_assignee,
      nextPrincipalId: row.next_principal_id,
      nextAssignee: row.next_assignee,
    };
    if (
      digest(renderDevMmAssignPreview(snapshot)) !== row.preview_digest ||
      !(await this.verify.confirmation(this.scope, {
        previewPostId: row.preview_post_id,
        previewDigest: row.preview_digest,
        confirmationPostId: row.confirmation_post_id,
      }))
    )
      return null;
    const claimed = await this.transition(
      `UPDATE dev_mm_assign_drafts SET state='DISPATCHING',updated_at=clock_timestamp()
      WHERE id=$1 AND workspace_id=$2 AND project_id=$3 AND principal_id=$4 AND author_mm_user_id=$5
      AND channel_id=$6 AND root_post_id=$7 AND state='CONFIRMED' AND expires_at>clock_timestamp()
      AND preview_post_id=$8 AND preview_digest=$9 AND confirmation_post_id=$10 RETURNING id`,
      [...params, row.preview_post_id, row.preview_digest, row.confirmation_post_id],
    );
    return claimed ? snapshot : null;
  }

  async finish(id: string, state: "NOT_SENT" | "AMBIGUOUS" | "APPLIED") {
    return await this.transition(
      `UPDATE dev_mm_assign_drafts SET state=$8,updated_at=clock_timestamp()
      WHERE id=$1 AND workspace_id=$2 AND project_id=$3 AND principal_id=$4 AND author_mm_user_id=$5
      AND channel_id=$6 AND root_post_id=$7 AND state='DISPATCHING' RETURNING id`,
      [...this.params(id), state],
    );
  }

  private async transition(sql: string, params: unknown[]) {
    return await this.source.transaction(async (manager) => {
      await this.allowed(manager);
      return returned<{ id: string }>(await manager.query(sql, params)).length === 1;
    });
  }
}
