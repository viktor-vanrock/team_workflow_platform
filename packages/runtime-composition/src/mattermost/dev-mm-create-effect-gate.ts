import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type { DataSource, EntityManager } from "typeorm";

import { type JsonValue, sha256 } from "@awp/platform-contracts";
import { assertExactRevisionRef, type ConnectorCommand, type ExactRevisionRef, validateAuthorizationBasis } from "@awp/platform-core";

import { TypeOrmProjectEffectGuard } from "../onboarding/project-effect-guard.ts";
import { devQaProjectId, devQaWorkspaceId } from "../pilot/dev-qa-config.ts";
import { assertDevMmCreateCommandConfiguration } from "./dev-mm-create-command.ts";
import { renderDevMmCreatePreview } from "./dev-mm-create-preview.ts";
import { currentDevMmPollCreateCommandAuthority } from "./dev-mm-poll-read-authority.ts";

export async function revalidateDevMmCreateCommandEffect(input: {
  source: DataSource;
  env: Readonly<Record<string, string | undefined>>;
  command: ConnectorCommand;
}) {
  return await input.source.transaction("REPEATABLE READ", async (manager) =>
    await revalidateDevMmCreateCommandEffectInTransaction({ manager, env: input.env, command: input.command }));
}

export async function revalidateDevMmCreateCommandEffectInTransaction(input: {
  manager: EntityManager;
  env: Readonly<Record<string, string | undefined>>;
  command: ConnectorCommand;
}) {
  if (!input.manager.queryRunner?.isTransactionActive) throw new Error("DEV_MM_CREATE_EFFECT_TRANSACTION_REQUIRED");
  const command = input.command;
  const draftId = command.source.mattermostCreateDraftId;
  if (command.workspaceId !== devQaWorkspaceId || command.projectId !== devQaProjectId ||
    command.actor.kind !== "HUMAN" || command.commandType !== "mattermost.task.create" ||
    command.capability.key !== "operational-work-item" || command.capability.exactContractVersion !== "1.0.0" ||
    command.capability.operation !== "request.create" || command.capability.logicalRole !== "QA_REQUEST_AUTHORITY" ||
    command.recoveryPolicy !== "NONE_AMBIGUOUS" || typeof draftId !== "string" ||
    Object.keys(command.source).length !== 1 || command.status !== "QUEUED" ||
    !command.payload || typeof command.payload !== "object" || Array.isArray(command.payload) ||
    sha256(command.payload as JsonValue) !== command.payloadHash || sha256(command.target as JsonValue) !== command.targetHash)
    throw new Error("DEV_MM_CREATE_EFFECT_COMMAND_INVALID");
  const pins = command.expectedExternalState;
  if (!pins || typeof pins !== "object" || Array.isArray(pins) ||
    Object.keys(pins).sort().join(",") !== "bindingRef,mappingRef,profileRef")
    throw new Error("DEV_MM_CREATE_EFFECT_PINS_INVALID");
  const { bindingRef, profileRef, mappingRef } = pins as { bindingRef: ExactRevisionRef;
    profileRef: ExactRevisionRef; mappingRef: ExactRevisionRef };
  if ([bindingRef, profileRef, mappingRef].some((ref) => !ref || typeof ref !== "object" || Array.isArray(ref)))
    throw new Error("DEV_MM_CREATE_EFFECT_PINS_INVALID");
  [bindingRef, profileRef, mappingRef].forEach(assertExactRevisionRef);
  if (bindingRef.id !== command.bindingRef.id || bindingRef.version !== command.bindingRef.version ||
    profileRef.id !== command.profileRef.id || profileRef.version !== command.profileRef.version)
    throw new Error("DEV_MM_CREATE_EFFECT_PINS_INVALID");
  const manager = input.manager;
  const scope = { kind: "PROJECT" as const, workspaceId: command.workspaceId, projectId: command.projectId };
  await new TypeOrmProjectEffectGuard(manager).assertEffectsAllowed(scope);
  const rows = await manager.query(`SELECT author_mm_user_id,draft,preview_digest FROM dev_mm_create_drafts
      WHERE id=$1 AND workspace_id=$2 AND project_id=$3 AND principal_id=$4 AND state='CONFIRMED'
        AND confirmation_post_id IS NOT NULL AND expires_at>clock_timestamp() FOR SHARE`,
  [draftId, command.workspaceId, command.projectId, command.actor.principalId]) as
    { author_mm_user_id: string; draft: Record<string, unknown>; preview_digest: string }[];
  if (rows.length !== 1 || !isDeepStrictEqual(rows[0]!.draft, command.payload) ||
    createHash("sha256").update(renderDevMmCreatePreview(rows[0]!.draft)).digest("hex") !== rows[0]!.preview_digest)
    throw new Error("DEV_MM_CREATE_EFFECT_DRAFT_INVALID");
  const authority = await currentDevMmPollCreateCommandAuthority(manager, input.env, rows[0]!.author_mm_user_id);
  if (authority.state !== "AUTHORIZED" || !isDeepStrictEqual(authority.actor, command.actor) ||
    authority.classification !== command.dataClassificationKey)
    throw new Error("DEV_MM_CREATE_EFFECT_ACCESS_DENIED");
  validateAuthorizationBasis(scope, authority.basis);
  const target = await assertDevMmCreateCommandConfiguration({ manager, draft: rows[0]!.draft,
    bindingRef, profileRef, mappingRef });
  if (!isDeepStrictEqual(command.target, { workspaceId: command.workspaceId, projectId: command.projectId,
    projectKey: target.projectKey })) throw new Error("DEV_MM_CREATE_EFFECT_TARGET_INVALID");
  const configurationHash = sha256({ bindingRef: { ...bindingRef }, profileRef: { ...profileRef },
    mappingRef: { ...mappingRef } });
  return { evaluatedAt: new Date(), authorizationBasis: authority.basis,
    authorizationBasisHash: sha256(authority.basis as unknown as JsonValue), configurationHash };
}

export function createDevMmCreateInvocationFence(input: {
  env: Readonly<Record<string, string | undefined>>;
  command: ConnectorCommand;
  gate: Awaited<ReturnType<typeof revalidateDevMmCreateCommandEffect>>;
  verifiedConfirmation: Readonly<{
    channelId: string;
    previewPostId: string;
    previewDigest: string;
    confirmationPostId: string;
  }>;
}) {
  return async (manager: EntityManager, current: ConnectorCommand) => {
    if (current.id !== input.command.id || current.workspaceId !== input.command.workspaceId ||
      current.projectId !== input.command.projectId || current.payloadHash !== input.command.payloadHash ||
      current.targetHash !== input.command.targetHash || !isDeepStrictEqual(current.actor, input.command.actor) ||
      !isDeepStrictEqual(current.expectedExternalState, input.command.expectedExternalState) ||
      !isDeepStrictEqual(current.source, input.command.source))
      throw new Error("DEV_MM_CREATE_EFFECT_COMMAND_CHANGED");
    const gate = await revalidateDevMmCreateCommandEffectInTransaction({ manager, env: input.env, command: current });
    if (gate.authorizationBasisHash !== input.gate.authorizationBasisHash ||
      gate.configurationHash !== input.gate.configurationHash)
      throw new Error("DEV_MM_CREATE_EFFECT_AUTHORITY_CHANGED");
    const proof = input.verifiedConfirmation;
    const result = await manager.query(`UPDATE dev_mm_create_drafts
      SET state='DISPATCHING',updated_at=clock_timestamp()
      WHERE id=$1 AND workspace_id=$2 AND project_id=$3 AND principal_id=$4
        AND preview_channel_id=$5 AND preview_post_id=$6 AND preview_digest=$7
        AND confirmation_post_id=$8 AND state='CONFIRMED' AND expires_at>clock_timestamp()
      RETURNING id`, [current.source.mattermostCreateDraftId, current.workspaceId, current.projectId,
      current.actor.principalId, proof.channelId, proof.previewPostId, proof.previewDigest,
      proof.confirmationPostId]) as unknown;
    const rows = Array.isArray(result) && Array.isArray(result[0]) ? result[0] : result;
    if (!Array.isArray(rows) || rows.length !== 1) throw new Error("DEV_MM_CREATE_EFFECT_PROOF_CHANGED");
  };
}
