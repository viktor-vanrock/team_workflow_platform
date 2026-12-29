import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type { DataSource } from "typeorm";

import { type JsonValue, sha256 } from "@awp/platform-contracts";
import type { ConnectorCommand } from "@awp/platform-core";

import { devQaProjectId, devQaWorkspaceId } from "../pilot/dev-qa-config.ts";
import { devMattermostChannelId } from "./dev-mattermost-policy.ts";
import { interpretDevMmAssignConfirmation } from "./dev-mm-assign-confirmation.ts";
import { renderDevMmAssignPreview } from "./dev-mm-assign-draft-store.ts";
import { verifyDevMmCreateThreadConfirmation } from "./dev-mm-create-thread-confirmation.ts";
import { readDevMmPollVerifiedSource } from "./dev-mm-poll-page.ts";
import { currentDevMmPollAssignCommandAuthority } from "./dev-mm-poll-read-authority.ts";

export function createDevMmAssignWorkerConfirmation(input: {
  source: DataSource;
  env: Readonly<Record<string, string | undefined>>;
  fetchPage: (page: number, perPage: number) => Promise<unknown>;
}) {
  return async (command: ConnectorCommand) => {
    const draftId = command.source.mattermostAssignDraftId;
    if (
      command.workspaceId !== devQaWorkspaceId ||
      command.projectId !== devQaProjectId ||
      command.commandType !== "mattermost.task.assign" ||
      command.status !== "QUEUED" ||
      command.actor.kind !== "HUMAN" ||
      typeof draftId !== "string" ||
      Object.keys(command.source).length !== 1 ||
      command.recoveryPolicy !== "NONE_AMBIGUOUS" ||
      !command.payload ||
      typeof command.payload !== "object" ||
      Array.isArray(command.payload) ||
      sha256(command.payload as JsonValue) !== command.payloadHash
    )
      throw new Error("DEV_MM_ASSIGN_WORKER_CONFIRMATION_INVALID");
    const principalId = command.actor.principalId;
    const readDraft = async () =>
      await input.source.transaction(async (manager) => {
        const rows = (await manager.query(
          `SELECT author_mm_user_id,channel_id,root_post_id,source_post_id,
        preview_post_id,preview_digest,confirmation_post_id,issue_key,issue_summary,previous_assignee,
        next_principal_id,next_assignee FROM dev_mm_assign_drafts
        WHERE id=$1 AND workspace_id=$2 AND project_id=$3 AND principal_id=$4
        AND state='CONFIRMED' AND expires_at>clock_timestamp()`,
          [draftId, command.workspaceId, command.projectId, principalId],
        )) as {
          author_mm_user_id: string;
          channel_id: string;
          root_post_id: string;
          source_post_id: string;
          preview_post_id: string;
          preview_digest: string;
          confirmation_post_id: string;
          issue_key: string;
          issue_summary: string;
          previous_assignee: string | null;
          next_principal_id: string;
          next_assignee: string;
        }[];
        if (rows.length !== 1 || !rows[0] || rows[0].channel_id !== devMattermostChannelId)
          return null;
        const row = rows[0];
        const authority = await currentDevMmPollAssignCommandAuthority(
          manager,
          input.env,
          row.author_mm_user_id,
        );
        if (
          authority.state !== "AUTHORIZED" ||
          !isDeepStrictEqual(authority.actor, command.actor) ||
          authority.classification !== command.dataClassificationKey
        )
          return null;
        const snapshot = {
          issueKey: row.issue_key,
          summary: row.issue_summary,
          previousAssignee: row.previous_assignee,
          nextPrincipalId: row.next_principal_id,
          nextAssignee: row.next_assignee,
        };
        if (
          !isDeepStrictEqual(snapshot, command.payload) ||
          createHash("sha256").update(renderDevMmAssignPreview(snapshot)).digest("hex") !==
            row.preview_digest
        )
          return null;
        return row;
      });
    const draft = await readDraft();
    if (!draft) return null;
    const source = await readDevMmPollVerifiedSource({
      postId: draft.source_post_id,
      authorId: draft.author_mm_user_id,
      allowUnmentioned: true,
      fetchPage: input.fetchPage,
    });
    if (!source || (source.rootId || source.postId) !== draft.root_post_id) return null;
    const proof = {
      channelId: draft.channel_id,
      rootId: draft.root_post_id,
      authorId: draft.author_mm_user_id,
      previewPostId: draft.preview_post_id,
      previewDigest: draft.preview_digest,
      confirmationPostId: draft.confirmation_post_id,
    };
    if (
      !(await verifyDevMmCreateThreadConfirmation({
        ...proof,
        fetchPage: input.fetchPage,
        interpret: async ({ reply }) => interpretDevMmAssignConfirmation(reply),
      }))
    )
      return null;
    const current = await readDevMmPollVerifiedSource({
      postId: draft.source_post_id,
      authorId: draft.author_mm_user_id,
      allowUnmentioned: true,
      fetchPage: input.fetchPage,
    });
    if (!isDeepStrictEqual(source, current) || !isDeepStrictEqual(draft, await readDraft()))
      return null;
    return {
      channelId: proof.channelId,
      rootId: proof.rootId,
      previewPostId: proof.previewPostId,
      previewDigest: proof.previewDigest,
      confirmationPostId: proof.confirmationPostId,
    };
  };
}
