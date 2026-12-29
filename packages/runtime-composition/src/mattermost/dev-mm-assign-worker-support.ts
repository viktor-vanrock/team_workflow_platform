import { isDeepStrictEqual } from "node:util";

import type { DataSource } from "typeorm";

import { type JsonValue, sha256 } from "@awp/platform-contracts";
import type { ConnectorCommand, ExactRevisionRef } from "@awp/platform-core";

import type { DeploymentPolicy } from "../pilot/deployment-config.ts";
import { devQaProjectId, devQaWorkspaceId } from "../pilot/dev-qa-config.ts";
import { type DevMmAssignSnapshot, renderDevMmAssignPreview } from "./dev-mm-assign-draft-store.ts";
import { createDevMmAssignRuntime } from "./dev-mm-assign-runtime.ts";
import { createDevMmAssignWorkerConfirmation } from "./dev-mm-assign-worker-confirmation.ts";

export function createDevMmAssignWorkerSupport(input: {
  source: DataSource;
  env: NodeJS.ProcessEnv;
  deployment: DeploymentPolicy;
  connectionId: string;
  identityIssuer?: string;
  profileRef: ExactRevisionRef;
  mappingRef: ExactRevisionRef;
  endpoint: string;
  transport: typeof fetch;
  fetchPage: (page: number, perPage: number) => Promise<unknown>;
}) {
  return {
    verifyConfirmation: createDevMmAssignWorkerConfirmation(input),
    revalidateDraft: async (command: ConnectorCommand, draft: DevMmAssignSnapshot) => {
      const draftId = command.source.mattermostAssignDraftId;
      if (
        command.workspaceId !== devQaWorkspaceId ||
        command.projectId !== devQaProjectId ||
        command.commandType !== "mattermost.task.assign" ||
        !["QUEUED", "DISPATCHED"].includes(command.status) ||
        command.actor.kind !== "HUMAN" ||
        typeof draftId !== "string" ||
        Object.keys(command.source).length !== 1 ||
        command.recoveryPolicy !== "NONE_AMBIGUOUS" ||
        !isDeepStrictEqual(draft, command.payload) ||
        !isDeepStrictEqual(command.profileRef, input.profileRef) ||
        !command.expectedExternalState ||
        typeof command.expectedExternalState !== "object" ||
        Array.isArray(command.expectedExternalState) ||
        !isDeepStrictEqual(
          (command.expectedExternalState as Record<string, unknown>).mappingRef,
          input.mappingRef,
        ) ||
        sha256(draft as JsonValue) !== command.payloadHash
      )
        throw new Error("DEV_MM_ASSIGN_WORKER_DRAFT_INVALID");
      renderDevMmAssignPreview(draft);
      const principalId = command.actor.principalId;
      const rows = (await input.source.query(
        `SELECT author_mm_user_id,issue_key,issue_summary,previous_assignee,
        next_principal_id,next_assignee FROM dev_mm_assign_drafts
        WHERE id=$1 AND workspace_id=$2 AND project_id=$3 AND principal_id=$4
        AND state=$5 AND expires_at>clock_timestamp()`,
        [
          draftId,
          command.workspaceId,
          command.projectId,
          principalId,
          command.status === "QUEUED" ? "CONFIRMED" : "DISPATCHING",
        ],
      )) as {
        author_mm_user_id: string;
        issue_key: string;
        issue_summary: string;
        previous_assignee: string | null;
        next_principal_id: string;
        next_assignee: string;
      }[];
      const row = rows[0];
      if (
        rows.length !== 1 ||
        !row ||
        !isDeepStrictEqual(draft, {
          issueKey: row.issue_key,
          summary: row.issue_summary,
          previousAssignee: row.previous_assignee,
          nextPrincipalId: row.next_principal_id,
          nextAssignee: row.next_assignee,
        })
      )
        return false;
      const runtime = createDevMmAssignRuntime({
        ...input,
        authorId: row.author_mm_user_id,
        principalId,
        renew: async () => {},
      });
      return await runtime.revalidate(draft);
    },
  };
}
