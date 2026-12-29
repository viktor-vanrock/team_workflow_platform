import type { EntityManager } from "typeorm";

import { type JsonValue, sha256 } from "@awp/platform-contracts";
import type { ConnectorCommand } from "@awp/platform-core";

export async function completeDevMmCreateInTransaction(input: {
  manager: EntityManager;
  command: ConnectorCommand;
  issueKey: string;
}): Promise<void> {
  const { manager, command, issueKey } = input;
  const draftId = command.source.mattermostCreateDraftId;
  const payload = command.payload;
  if (!manager.queryRunner?.isTransactionActive || command.status !== "DISPATCHED" ||
    command.commandType !== "mattermost.task.create" || command.actor.kind !== "HUMAN" ||
    typeof draftId !== "string" || Object.keys(command.source).length !== 1 ||
    !payload || typeof payload !== "object" || Array.isArray(payload) || !("projectKey" in payload) ||
    sha256(payload as JsonValue) !== command.payloadHash ||
    typeof payload.projectKey !== "string" || !/^[A-Z][A-Z0-9_]{0,31}$/u.test(payload.projectKey) ||
    typeof issueKey !== "string" || !new RegExp(`^${payload.projectKey}-[1-9][0-9]{0,15}$`, "u").test(issueKey))
    throw new Error("DEV_MM_CREATE_COMPLETION_INVALID");
  const result = await manager.query(`UPDATE dev_mm_create_drafts
    SET state='CREATED',jira_issue_key=$6,updated_at=clock_timestamp()
    WHERE id=$1 AND workspace_id=$2 AND project_id=$3 AND principal_id=$4
      AND state='DISPATCHING' AND draft=$5::jsonb RETURNING id`, [draftId,
    command.workspaceId, command.projectId, command.actor.principalId, JSON.stringify(payload), issueKey]) as unknown;
  const rows = Array.isArray(result) && Array.isArray(result[0]) ? result[0] : result;
  if (!Array.isArray(rows) || rows.length !== 1) throw new Error("DEV_MM_CREATE_COMPLETION_CONFLICT");
}

export async function failDevMmCreateInTransaction(input: {
  manager: EntityManager;
  command: ConnectorCommand;
  state: "NOT_SENT" | "AMBIGUOUS";
  now: Date;
}): Promise<void> {
  const { manager, command, state, now } = input;
  const draftId = command.source.mattermostCreateDraftId;
  const payload = command.payload;
  if (!manager.queryRunner?.isTransactionActive || command.commandType !== "mattermost.task.create" ||
    command.actor.kind !== "HUMAN" || typeof draftId !== "string" || Object.keys(command.source).length !== 1 ||
    command.recoveryPolicy !== "NONE_AMBIGUOUS" || !payload || typeof payload !== "object" || Array.isArray(payload) ||
    sha256(payload as JsonValue) !== command.payloadHash || !(now instanceof Date) || !Number.isFinite(now.getTime()) ||
    (state === "NOT_SENT" && (command.status !== "QUEUED" || command.effectInvocationStartedAt !== undefined)) ||
    (state === "AMBIGUOUS" && (command.status !== "DISPATCHED" ||
      !(command.effectInvocationStartedAt instanceof Date) || !Number.isFinite(command.effectInvocationStartedAt.getTime()) ||
      !(command.executionLeaseExpiresAt instanceof Date) || !Number.isFinite(command.executionLeaseExpiresAt.getTime()) ||
      command.executionLeaseExpiresAt.getTime() > now.getTime())) ||
    !["NOT_SENT", "AMBIGUOUS"].includes(state))
    throw new Error("DEV_MM_CREATE_FAILURE_INVALID");
  const result = await manager.query(`UPDATE dev_mm_create_drafts
    SET state=$6,updated_at=clock_timestamp()
    WHERE id=$1 AND workspace_id=$2 AND project_id=$3 AND principal_id=$4
      AND state=$7 AND draft=$5::jsonb RETURNING id`, [draftId, command.workspaceId, command.projectId,
    command.actor.principalId, JSON.stringify(payload), state, state === "NOT_SENT" ? "CONFIRMED" : "DISPATCHING"]) as unknown;
  const rows = Array.isArray(result) && Array.isArray(result[0]) ? result[0] : result;
  if (!Array.isArray(rows) || rows.length !== 1) throw new Error("DEV_MM_CREATE_FAILURE_CONFLICT");
}
