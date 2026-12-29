import type { DataSource } from "typeorm";

import { type JsonValue, sha256 } from "@awp/platform-contracts";
import type { ConnectorCommand } from "@awp/platform-core";

import type { DevMmAgentModel } from "../hermes/dev-mm-agent.ts";
import { devQaProjectId, devQaWorkspaceId } from "../pilot/dev-qa-config.ts";
import { devMattermostChannelId } from "./dev-mattermost-policy.ts";
import { interpretDevMmCreateConfirmation } from "./dev-mm-create-confirmation-intent.ts";
import { DevMmCreateDraftStore } from "./dev-mm-create-draft-store.ts";
import { verifyDevMmCreateThreadConfirmation } from "./dev-mm-create-thread-confirmation.ts";
import { verifyDevMmDirectConfirmation, verifyDevMmDirectPreview } from "./dev-mm-direct-page.ts";
import { readDevMmPollVerifiedSource } from "./dev-mm-poll-page.ts";
import { currentDevMmPollCreateAuthority } from "./dev-mm-poll-read-authority.ts";

export function createDevMmCreateWorkerConfirmation(input: {
  source: DataSource;
  env: Readonly<Record<string, string | undefined>>;
  model: DevMmAgentModel;
  fetchPublicPage?: (page: number, perPage: number) => Promise<unknown>;
  open: (target: { authorId: string; principalId: string; channelId: string }) => Promise<{
    page: (page: number, perPage: number) => Promise<unknown>;
    close: () => void;
  }>;
}) {
  return async (command: ConnectorCommand) => {
    const draftId = command.source.mattermostCreateDraftId;
    if (command.workspaceId !== devQaWorkspaceId || command.projectId !== devQaProjectId ||
      command.commandType !== "mattermost.task.create" || command.status !== "QUEUED" ||
      command.actor.kind !== "HUMAN" || typeof draftId !== "string" || Object.keys(command.source).length !== 1 ||
      command.recoveryPolicy !== "NONE_AMBIGUOUS" || !command.payload || typeof command.payload !== "object" ||
      Array.isArray(command.payload) || sha256(command.payload as JsonValue) !== command.payloadHash)
      throw new Error("DEV_MM_CREATE_WORKER_CONFIRMATION_INVALID");
    const principalId = command.actor.principalId;
    const draftSource = await input.source.transaction(async (manager) => {
      const rows = await manager.query(`SELECT author_mm_user_id,source_post_id FROM dev_mm_create_drafts
        WHERE id=$1 AND workspace_id=$2 AND project_id=$3 AND principal_id=$4
          AND state='CONFIRMED' AND expires_at>clock_timestamp()`,
      [draftId, command.workspaceId, command.projectId, principalId]) as { author_mm_user_id: string; source_post_id: string }[];
      return rows.length === 1 ? rows[0]! : null;
    });
    if (!draftSource) return null;
    const authorId = draftSource.author_mm_user_id;
    const store = new DevMmCreateDraftStore(input.source, { workspaceId: command.workspaceId,
      projectId: command.projectId, principalId, authorId }, async (manager) => {
      const authority = await currentDevMmPollCreateAuthority(manager, input.env, authorId, ["INTERNAL"]);
      return authority.state === "ALLOWED" && authority.principalId === principalId;
    }, {
      preview: async (scope, proof) => {
        const reader = await input.open({ authorId: scope.authorId, principalId: scope.principalId, channelId: proof.channelId });
        try { return await verifyDevMmDirectPreview({ ...proof, authorId: scope.authorId, fetchPage: reader.page }); }
        finally { reader.close(); }
      },
      confirmation: async (scope, proof) => {
        if (proof.channelId === devMattermostChannelId) {
          if (!input.fetchPublicPage) return false;
          const source = await readDevMmPollVerifiedSource({ postId: draftSource.source_post_id,
            authorId: scope.authorId, fetchPage: input.fetchPublicPage, allowUnmentioned: true });
          if (!source) return false;
          const rootId = source.rootId || source.postId;
          const confirmed = await verifyDevMmCreateThreadConfirmation({ ...proof, rootId, authorId: scope.authorId,
            fetchPage: input.fetchPublicPage,
            interpret: async (pair) => await interpretDevMmCreateConfirmation({ ...pair, model: input.model,
              signal: AbortSignal.timeout(23000), failOnUnavailable: true }) });
          if (!confirmed) return false;
          const current = await readDevMmPollVerifiedSource({ postId: draftSource.source_post_id,
            authorId: scope.authorId, fetchPage: input.fetchPublicPage, allowUnmentioned: true });
          return JSON.stringify(source) === JSON.stringify(current);
        }
        const reader = await input.open({ authorId: scope.authorId, principalId: scope.principalId, channelId: proof.channelId });
        try {
          return await verifyDevMmDirectConfirmation({ ...proof, authorId: scope.authorId, fetchPage: reader.page,
            propagateErrors: true,
            interpret: async (pair) => await interpretDevMmCreateConfirmation({ ...pair, model: input.model,
              signal: AbortSignal.timeout(23000), failOnUnavailable: true }) });
        } finally { reader.close(); }
      },
    });
    try {
      return await store.verifiedConfirmation(draftId);
    } catch (error) {
      if (error instanceof Error && error.message === "DEV_MM_CREATE_CONFIRMATION_UNVERIFIED") return null;
      throw error;
    }
  };
}
