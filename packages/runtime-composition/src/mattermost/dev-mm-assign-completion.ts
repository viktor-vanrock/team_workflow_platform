import type { EntityManager } from "typeorm";

import { type JsonValue, sha256 } from "@awp/platform-contracts";
import type { ConnectorCommand } from "@awp/platform-core";

import { type DevMmAssignSnapshot, renderDevMmAssignPreview } from "./dev-mm-assign-draft-store.ts";

function validatedSnapshot(manager: EntityManager, command: ConnectorCommand): DevMmAssignSnapshot {
  const payload = command.payload;
  if (
    !manager.queryRunner?.isTransactionActive ||
    command.commandType !== "mattermost.task.assign" ||
    command.actor.kind !== "HUMAN" ||
    typeof command.source.mattermostAssignDraftId !== "string" ||
    Object.keys(command.source).length !== 1 ||
    command.recoveryPolicy !== "NONE_AMBIGUOUS" ||
    !payload ||
    typeof payload !== "object" ||
    Array.isArray(payload) ||
    sha256(payload as JsonValue) !== command.payloadHash
  )
    throw new Error("DEV_MM_ASSIGN_COMPLETION_INVALID");
  const snapshot = payload as DevMmAssignSnapshot;
  renderDevMmAssignPreview(snapshot);
  return snapshot;
}

async function updateDraft(input: {
  manager: EntityManager;
  command: ConnectorCommand;
  snapshot: DevMmAssignSnapshot;
  state: "APPLIED" | "NOT_SENT" | "AMBIGUOUS";
  previousState: "CONFIRMED" | "DISPATCHING";
}) {
  const { manager, command, snapshot, state, previousState } = input;
  if (command.actor.kind !== "HUMAN") throw new Error("DEV_MM_ASSIGN_COMPLETION_INVALID");
  const result = (await manager.query(
    `UPDATE dev_mm_assign_drafts SET state=$10,updated_at=clock_timestamp()
    WHERE id=$1 AND workspace_id=$2 AND project_id=$3 AND principal_id=$4
      AND issue_key=$5 AND issue_summary=$6 AND previous_assignee IS NOT DISTINCT FROM $7
      AND next_principal_id=$8 AND next_assignee=$9 AND state=$11 RETURNING id`,
    [
      command.source.mattermostAssignDraftId,
      command.workspaceId,
      command.projectId,
      command.actor.principalId,
      snapshot.issueKey,
      snapshot.summary,
      snapshot.previousAssignee,
      snapshot.nextPrincipalId,
      snapshot.nextAssignee,
      state,
      previousState,
    ],
  )) as unknown;
  const rows = Array.isArray(result) && Array.isArray(result[0]) ? result[0] : result;
  if (!Array.isArray(rows) || rows.length !== 1)
    throw new Error("DEV_MM_ASSIGN_COMPLETION_CONFLICT");
}

export async function completeDevMmAssignInTransaction(input: {
  manager: EntityManager;
  command: ConnectorCommand;
  observedAssignee: string;
}): Promise<void> {
  const snapshot = validatedSnapshot(input.manager, input.command);
  if (input.command.status !== "DISPATCHED" || input.observedAssignee !== snapshot.nextAssignee)
    throw new Error("DEV_MM_ASSIGN_COMPLETION_INVALID");
  await updateDraft({ ...input, snapshot, state: "APPLIED", previousState: "DISPATCHING" });
}

export async function failDevMmAssignInTransaction(input: {
  manager: EntityManager;
  command: ConnectorCommand;
  state: "NOT_SENT" | "AMBIGUOUS";
  now: Date;
}): Promise<void> {
  const { command, state, now } = input;
  const snapshot = validatedSnapshot(input.manager, command);
  if (
    !(now instanceof Date) ||
    !Number.isFinite(now.getTime()) ||
    (state === "NOT_SENT" &&
      (command.status !== "QUEUED" || command.effectInvocationStartedAt !== undefined)) ||
    (state === "AMBIGUOUS" &&
      (command.status !== "DISPATCHED" ||
        !(command.effectInvocationStartedAt instanceof Date) ||
        !Number.isFinite(command.effectInvocationStartedAt.getTime()) ||
        !(command.executionLeaseExpiresAt instanceof Date) ||
        !Number.isFinite(command.executionLeaseExpiresAt.getTime()) ||
        command.executionLeaseExpiresAt.getTime() > now.getTime())) ||
    !["NOT_SENT", "AMBIGUOUS"].includes(state)
  )
    throw new Error("DEV_MM_ASSIGN_FAILURE_INVALID");
  await updateDraft({
    ...input,
    snapshot,
    previousState: state === "NOT_SENT" ? "CONFIRMED" : "DISPATCHING",
  });
}
