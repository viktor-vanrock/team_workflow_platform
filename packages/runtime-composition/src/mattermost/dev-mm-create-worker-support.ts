import { isDeepStrictEqual } from "node:util";

import type { DataSource } from "typeorm";

import { type JsonValue, sha256 } from "@awp/platform-contracts";
import type { ConnectorCommand, ExactRevisionRef } from "@awp/platform-core";

import type { DevMmAgentModel } from "../hermes/dev-mm-agent.ts";
import type { DeploymentPolicy } from "../pilot/deployment-config.ts";
import { devQaProjectId, devQaWorkspaceId } from "../pilot/dev-qa-config.ts";
import { createDevMmCreateRuntime } from "./dev-mm-create-runtime.ts";
import { createDevMmCreateWorkerConfirmation } from "./dev-mm-create-worker-confirmation.ts";

export function createDevMmCreateWorkerSupport(input: {
  source: DataSource;
  env: NodeJS.ProcessEnv;
  deployment: DeploymentPolicy;
  connectionId: string;
  identityIssuer?: string;
  providerNamespace: string;
  profileRef: ExactRevisionRef;
  mappingRef: ExactRevisionRef;
  endpoint: string;
  transport: typeof fetch;
  model: DevMmAgentModel;
  fetchPublicPage?: (page: number, perPage: number) => Promise<unknown>;
  open: (target: { authorId: string; principalId: string; channelId: string }) => Promise<{
    page: (page: number, perPage: number) => Promise<unknown>;
    close: () => void;
  }>;
}) {
  return {
    verifyConfirmation: createDevMmCreateWorkerConfirmation(input),
    revalidateDraft: async (command: ConnectorCommand, draft: Record<string, unknown>) => {
      const draftId = command.source.mattermostCreateDraftId;
      if (command.workspaceId !== devQaWorkspaceId || command.projectId !== devQaProjectId ||
        command.commandType !== "mattermost.task.create" || !["QUEUED", "DISPATCHED"].includes(command.status) ||
        command.actor.kind !== "HUMAN" || typeof draftId !== "string" || Object.keys(command.source).length !== 1 ||
        command.recoveryPolicy !== "NONE_AMBIGUOUS" || !isDeepStrictEqual(draft, command.payload) ||
        !isDeepStrictEqual(command.profileRef, input.profileRef) ||
        !command.expectedExternalState || typeof command.expectedExternalState !== "object" ||
        Array.isArray(command.expectedExternalState) ||
        !isDeepStrictEqual((command.expectedExternalState as Record<string, unknown>).mappingRef, input.mappingRef) ||
        sha256(draft as JsonValue) !== command.payloadHash) throw new Error("DEV_MM_CREATE_WORKER_DRAFT_INVALID");
      const principalId = command.actor.principalId;
      const rows = await input.source.query(`SELECT author_mm_user_id,draft FROM dev_mm_create_drafts
        WHERE id=$1 AND workspace_id=$2 AND project_id=$3 AND principal_id=$4
          AND state=$5 AND expires_at>clock_timestamp()`, [draftId, command.workspaceId, command.projectId,
        principalId, command.status === "QUEUED" ? "CONFIRMED" : "DISPATCHING"]) as
        { author_mm_user_id: string; draft: unknown }[];
      if (rows.length !== 1 || !isDeepStrictEqual(rows[0]!.draft, draft)) return false;
      const runtime = createDevMmCreateRuntime({ ...input, authorId: rows[0]!.author_mm_user_id,
        principalId, renew: async () => {} });
      return await runtime.revalidate(draft);
    },
  };
}
