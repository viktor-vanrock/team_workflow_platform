import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type { DataSource, EntityManager } from "typeorm";

import { type JsonValue, sha256 } from "@awp/platform-contracts";
import {
  assertExactRevisionRef,
  type ConnectorCommand,
  type ExactRevisionRef,
  validateAuthorizationBasis,
} from "@awp/platform-core";

import { TypeOrmProjectEffectGuard } from "../onboarding/project-effect-guard.ts";
import { devQaProjectId, devQaWorkspaceId } from "../pilot/dev-qa-config.ts";
import { assertDevMmAssignConfiguration } from "./dev-mm-assign-command.ts";
import { type DevMmAssignSnapshot,renderDevMmAssignPreview } from "./dev-mm-assign-draft-store.ts";
import { currentDevMmPollAssignCommandAuthority } from "./dev-mm-poll-read-authority.ts";

type Proof = Readonly<{
  channelId: string;
  rootId: string;
  previewPostId: string;
  previewDigest: string;
  confirmationPostId: string;
}>;

export async function revalidateDevMmAssignEffect(input: {
  source: DataSource;
  env: Readonly<Record<string, string | undefined>>;
  command: ConnectorCommand;
}) {
  return await input.source.transaction(
    "REPEATABLE READ",
    async (manager) => await revalidateDevMmAssignEffectInTransaction({ ...input, manager }),
  );
}

export async function revalidateDevMmAssignEffectInTransaction(input: {
  manager: EntityManager;
  env: Readonly<Record<string, string | undefined>>;
  command: ConnectorCommand;
}) {
  if (!input.manager.queryRunner?.isTransactionActive)
    throw new Error("DEV_MM_ASSIGN_EFFECT_TRANSACTION_REQUIRED");
  if (input.env.AWP_DEV_MM_JIRA_ASSIGN_ENABLED !== "true")
    throw new Error("DEV_MM_ASSIGN_EFFECT_DISABLED");
  const command = input.command,
    draftId = command.source.mattermostAssignDraftId;
  if (
    command.workspaceId !== devQaWorkspaceId ||
    command.projectId !== devQaProjectId ||
    command.actor.kind !== "HUMAN" ||
    command.commandType !== "mattermost.task.assign" ||
    command.capability.key !== "operational-work-item" ||
    command.capability.exactContractVersion !== "1.0.0" ||
    command.capability.operation !== "request.assign" ||
    command.capability.logicalRole !== "QA_REQUEST_AUTHORITY" ||
    command.recoveryPolicy !== "NONE_AMBIGUOUS" ||
    typeof draftId !== "string" ||
    Object.keys(command.source).length !== 1 ||
    command.status !== "QUEUED" ||
    !command.payload ||
    typeof command.payload !== "object" ||
    Array.isArray(command.payload) ||
    sha256(command.payload as JsonValue) !== command.payloadHash ||
    sha256(command.target as JsonValue) !== command.targetHash
  )
    throw new Error("DEV_MM_ASSIGN_EFFECT_COMMAND_INVALID");
  const pins = command.expectedExternalState;
  if (
    !pins ||
    typeof pins !== "object" ||
    Array.isArray(pins) ||
    Object.keys(pins).sort().join(",") !== "bindingRef,mappingRef,profileRef"
  )
    throw new Error("DEV_MM_ASSIGN_EFFECT_PINS_INVALID");
  const { bindingRef, profileRef, mappingRef } = pins as {
    bindingRef: ExactRevisionRef;
    profileRef: ExactRevisionRef;
    mappingRef: ExactRevisionRef;
  };
  [bindingRef, profileRef, mappingRef].forEach(assertExactRevisionRef);
  if (
    bindingRef.id !== command.bindingRef.id ||
    bindingRef.version !== command.bindingRef.version ||
    profileRef.id !== command.profileRef.id ||
    profileRef.version !== command.profileRef.version
  )
    throw new Error("DEV_MM_ASSIGN_EFFECT_PINS_INVALID");
  const scope = {
    kind: "PROJECT" as const,
    workspaceId: command.workspaceId,
    projectId: command.projectId,
  };
  await new TypeOrmProjectEffectGuard(input.manager).assertEffectsAllowed(scope);
  const rows = (await input.manager.query(
    `SELECT author_mm_user_id,issue_key,issue_summary,previous_assignee,next_principal_id,
    next_assignee,preview_digest FROM dev_mm_assign_drafts WHERE id=$1 AND workspace_id=$2 AND project_id=$3 AND principal_id=$4
    AND state='CONFIRMED' AND confirmation_post_id IS NOT NULL AND expires_at>clock_timestamp() FOR SHARE`,
    [draftId, command.workspaceId, command.projectId, command.actor.principalId],
  )) as {
    author_mm_user_id: string;
    issue_key: string;
    issue_summary: string;
    previous_assignee: string | null;
    next_principal_id: string;
    next_assignee: string;
    preview_digest: string;
  }[];
  const row = rows[0];
  if (rows.length !== 1 || !row) throw new Error("DEV_MM_ASSIGN_EFFECT_DRAFT_INVALID");
  const snapshot: DevMmAssignSnapshot = {
    issueKey: row.issue_key,
    summary: row.issue_summary,
    previousAssignee: row.previous_assignee,
    nextPrincipalId: row.next_principal_id,
    nextAssignee: row.next_assignee,
  };
  if (
    !isDeepStrictEqual(snapshot, command.payload) ||
    createHash("sha256").update(renderDevMmAssignPreview(snapshot)).digest("hex") !==
      row.preview_digest ||
    !isDeepStrictEqual(command.target, {
      workspaceId: command.workspaceId,
      projectId: command.projectId,
      projectKey: "RNDB2C",
      issueKey: snapshot.issueKey,
    })
  )
    throw new Error("DEV_MM_ASSIGN_EFFECT_DRAFT_INVALID");
  const authority = await currentDevMmPollAssignCommandAuthority(
    input.manager,
    input.env,
    row.author_mm_user_id,
  );
  if (
    authority.state !== "AUTHORIZED" ||
    !isDeepStrictEqual(authority.actor, command.actor) ||
    authority.classification !== command.dataClassificationKey
  )
    throw new Error("DEV_MM_ASSIGN_EFFECT_ACCESS_DENIED");
  validateAuthorizationBasis(scope, authority.basis);
  await assertDevMmAssignConfiguration({
    manager: input.manager,
    bindingRef,
    profileRef,
    mappingRef,
  });
  return {
    evaluatedAt: new Date(),
    authorizationBasis: authority.basis,
    authorizationBasisHash: sha256(authority.basis as unknown as JsonValue),
    configurationHash: sha256({
      bindingRef: { ...bindingRef },
      profileRef: { ...profileRef },
      mappingRef: { ...mappingRef },
    }),
  };
}

export function createDevMmAssignInvocationFence(input: {
  env: Readonly<Record<string, string | undefined>>;
  command: ConnectorCommand;
  gate: Awaited<ReturnType<typeof revalidateDevMmAssignEffect>>;
  proof: Proof;
}) {
  return async (manager: EntityManager, current: ConnectorCommand) => {
    if (
      current.id !== input.command.id ||
      current.workspaceId !== input.command.workspaceId ||
      current.projectId !== input.command.projectId ||
      current.payloadHash !== input.command.payloadHash ||
      current.targetHash !== input.command.targetHash ||
      !isDeepStrictEqual(current.actor, input.command.actor) ||
      !isDeepStrictEqual(current.expectedExternalState, input.command.expectedExternalState) ||
      !isDeepStrictEqual(current.source, input.command.source)
    )
      throw new Error("DEV_MM_ASSIGN_EFFECT_COMMAND_CHANGED");
    const gate = await revalidateDevMmAssignEffectInTransaction({
      manager,
      env: input.env,
      command: current,
    });
    if (
      gate.authorizationBasisHash !== input.gate.authorizationBasisHash ||
      gate.configurationHash !== input.gate.configurationHash
    )
      throw new Error("DEV_MM_ASSIGN_EFFECT_AUTHORITY_CHANGED");
    const proof = input.proof;
    const result = (await manager.query(
      `UPDATE dev_mm_assign_drafts SET state='DISPATCHING',updated_at=clock_timestamp()
      WHERE id=$1 AND workspace_id=$2 AND project_id=$3 AND principal_id=$4 AND channel_id=$5 AND root_post_id=$6
        AND preview_post_id=$7 AND preview_digest=$8 AND confirmation_post_id=$9 AND state='CONFIRMED'
        AND expires_at>clock_timestamp() RETURNING id`,
      [
        current.source.mattermostAssignDraftId,
        current.workspaceId,
        current.projectId,
        current.actor.principalId,
        proof.channelId,
        proof.rootId,
        proof.previewPostId,
        proof.previewDigest,
        proof.confirmationPostId,
      ],
    )) as unknown;
    const rows = Array.isArray(result) && Array.isArray(result[0]) ? result[0] : result;
    if (!Array.isArray(rows) || rows.length !== 1)
      throw new Error("DEV_MM_ASSIGN_EFFECT_PROOF_CHANGED");
  };
}
