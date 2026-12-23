import { randomUUID } from "node:crypto";

import type { EntityManager } from "typeorm";

import { devQaProjectId, devQaWorkspaceId } from "../pilot/dev-qa-config.ts";
import { currentDevMmPollReadAuthority } from "./dev-mm-poll-read-authority.ts";

const mmId = /^[a-z0-9]{26}$/u;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu;
const returned = <Row>(value: unknown): Row[] =>
  (Array.isArray(value) && Array.isArray(value[0]) ? value[0] : value) as Row[];

async function candidateClassifications(
  manager: EntityManager,
  candidateBindingIds: readonly string[],
) {
  const rows = (await manager.query(
    `SELECT e.id::text AS binding_id,task.classification_key
     FROM external_principal_bindings e
     CROSS JOIN LATERAL (
       SELECT w.classification_key
       FROM operational_bindings b
       JOIN operational_projection_revisions p ON (p.workspace_id,p.project_id,p.id)=(b.workspace_id,b.project_id,b.current_projection_revision_id)
       JOIN work_items w ON (w.workspace_id,w.project_id,w.id)=(b.workspace_id,b.project_id,b.work_item_id)
       WHERE b.workspace_id=e.workspace_id AND b.project_id=$2 AND b.connection_header_id=e.connection_header_id
         AND b.external_entity_type='REQUEST' AND b.adapter_family='jira-dc-10-v2'
         AND w.classification_key IN ('PUBLIC','INTERNAL')
         AND p.authority_snapshot->'assignee'->>'externalPrincipalId'=e.external_principal_id
       ORDER BY b.id LIMIT 1 FOR SHARE OF b,p,w
     ) task
     WHERE e.workspace_id=$1 AND e.id=ANY($3::uuid[]) ORDER BY e.id`,
    [devQaWorkspaceId, devQaProjectId, candidateBindingIds],
  )) as { binding_id: string; classification_key: string }[];
  if (new Set(rows.map((row) => row.binding_id)).size !== candidateBindingIds.length) return null;
  return rows.map((row) => row.classification_key);
}

export async function createDevMmClarification(
  manager: EntityManager,
  env: Readonly<Record<string, string | undefined>>,
  input: Readonly<{
    authorId: string;
    postId: string;
    principalId: string;
    kind: "ASSIGNED_LIST" | "ASSIGNED_COUNT";
    candidateBindingIds: readonly string[];
  }>,
): Promise<string | null> {
  if (!manager.queryRunner?.isTransactionActive)
    throw new Error("DEV_MM_CLARIFICATION_TRANSACTION_REQUIRED");
  if (
    !mmId.test(input.authorId) ||
    !mmId.test(input.postId) ||
    !uuid.test(input.principalId) ||
    !["ASSIGNED_LIST", "ASSIGNED_COUNT"].includes(input.kind) ||
    input.candidateBindingIds.length < 2 ||
    input.candidateBindingIds.length > 10 ||
    input.candidateBindingIds.some((id) => !uuid.test(id)) ||
    new Set(input.candidateBindingIds.map((id) => id.toLowerCase())).size !==
      input.candidateBindingIds.length
  )
    throw new Error("DEV_MM_CLARIFICATION_INPUT_INVALID");
  await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
    `dev-mm-clarification:${devQaWorkspaceId}:${devQaProjectId}:${input.authorId}`,
  ]);
  const authority = await currentDevMmPollReadAuthority(manager, env, input.authorId);
  if (authority.state !== "ALLOWED" || authority.principalId !== input.principalId) return null;
  const candidates = (await manager.query(
    `SELECT e.id::text AS id FROM external_principal_bindings e
     WHERE e.workspace_id=$1 AND e.id=ANY($3::uuid[]) AND e.provider_namespace='jira.local'
       AND e.external_principal_kind='EXTERNAL_HUMAN' AND e.external_principal_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'
       AND e.state='VERIFIED' AND e.revoked_at IS NULL
       AND e.verified_at IS NOT NULL AND e.verification_evidence_hash ~ '^sha256:[0-9a-f]{64}$'
       AND EXISTS (SELECT 1 FROM operational_bindings b
         JOIN operational_projection_revisions p ON (p.workspace_id,p.project_id,p.id)=(b.workspace_id,b.project_id,b.current_projection_revision_id)
         JOIN work_items w ON (w.workspace_id,w.project_id,w.id)=(b.workspace_id,b.project_id,b.work_item_id)
         WHERE b.workspace_id=e.workspace_id AND b.project_id=$2 AND b.connection_header_id=e.connection_header_id
           AND b.external_entity_type='REQUEST' AND b.adapter_family='jira-dc-10-v2'
           AND w.classification_key IN ('PUBLIC','INTERNAL')
           AND p.authority_snapshot->'assignee'->>'externalPrincipalId'=e.external_principal_id)
     ORDER BY e.id FOR SHARE OF e`,
    [devQaWorkspaceId, devQaProjectId, input.candidateBindingIds],
  )) as { id: string }[];
  if (candidates.length !== input.candidateBindingIds.length) return null;
  const classifications = await candidateClassifications(manager, input.candidateBindingIds);
  if (!classifications?.length) return null;
  const rechecked = await currentDevMmPollReadAuthority(
    manager,
    env,
    input.authorId,
    classifications,
  );
  if (rechecked.state !== "ALLOWED" || rechecked.principalId !== authority.principalId) return null;
  await manager.query(
    `UPDATE dev_mm_clarifications SET state=CASE WHEN expires_at<=clock_timestamp() THEN 'EXPIRED' ELSE 'CANCELLED' END,candidate_snapshots=NULL,updated_at=clock_timestamp()
     WHERE workspace_id=$1 AND project_id=$2 AND author_mm_user_id=$3 AND state='PENDING'`,
    [devQaWorkspaceId, devQaProjectId, input.authorId],
  );
  const id = randomUUID();
  await manager.query(
    `INSERT INTO dev_mm_clarifications(id,workspace_id,project_id,principal_id,author_mm_user_id,source_post_id,request_kind,candidate_binding_ids,created_at,expires_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8::uuid[],statement_timestamp(),statement_timestamp()+interval '10 minutes')`,
    [
      id,
      devQaWorkspaceId,
      devQaProjectId,
      input.principalId,
      input.authorId,
      input.postId,
      input.kind,
      input.candidateBindingIds,
    ],
  );
  return id;
}

export async function consumeDevMmClarification(
  manager: EntityManager,
  env: Readonly<Record<string, string | undefined>>,
  input: Readonly<{
    authorId: string;
    principalId: string;
    clarificationId: string;
    bindingId: string;
    channelId: string;
    promptPostId: string;
    replyPostId: string;
  }>,
): Promise<{
  kind: "ASSIGNED_LIST" | "ASSIGNED_COUNT";
  login: string;
  connectionId: string;
} | null> {
  if (!manager.queryRunner?.isTransactionActive)
    throw new Error("DEV_MM_CLARIFICATION_TRANSACTION_REQUIRED");
  if (
    !mmId.test(input.authorId) ||
    !uuid.test(input.principalId) ||
    !uuid.test(input.clarificationId) ||
    !uuid.test(input.bindingId) ||
    !mmId.test(input.channelId) ||
    !mmId.test(input.promptPostId) ||
    !mmId.test(input.replyPostId) ||
    input.replyPostId === input.promptPostId
  )
    throw new Error("DEV_MM_CLARIFICATION_INPUT_INVALID");
  const authority = await currentDevMmPollReadAuthority(manager, env, input.authorId);
  if (authority.state !== "ALLOWED" || authority.principalId !== input.principalId) return null;
  const locked = (await manager.query(
    `SELECT id FROM external_principal_bindings WHERE workspace_id=$1 AND id=$2
       AND provider_namespace='jira.local' AND external_principal_kind='EXTERNAL_HUMAN'
       AND state='VERIFIED' AND revoked_at IS NULL AND verified_at IS NOT NULL
       AND verification_evidence_hash ~ '^sha256:[0-9a-f]{64}$' FOR SHARE`,
    [devQaWorkspaceId, input.bindingId],
  )) as unknown[];
  if (locked.length !== 1) return null;
  const classifications = await candidateClassifications(manager, [input.bindingId]);
  if (!classifications?.length) return null;
  const rechecked = await currentDevMmPollReadAuthority(
    manager,
    env,
    input.authorId,
    classifications,
  );
  if (rechecked.state !== "ALLOWED" || rechecked.principalId !== authority.principalId) return null;
  const rows = returned<{
    request_kind: "ASSIGNED_LIST" | "ASSIGNED_COUNT";
    external_principal_id: string;
    connection_header_id: string;
  }>(
    await manager.query(
      `UPDATE dev_mm_clarifications c SET state='PROCESSING',selected_binding_id=$6,reply_post_id=$9,updated_at=clock_timestamp()
     FROM external_principal_bindings e
     WHERE c.id=$1 AND c.workspace_id=$2 AND c.project_id=$3 AND c.principal_id=$4 AND c.author_mm_user_id=$5
       AND c.state='PENDING' AND c.expires_at>clock_timestamp() AND e.id=$6 AND e.id=ANY(c.candidate_binding_ids)
       AND c.dm_channel_id=$7 AND c.prompt_post_id=$8
       AND e.workspace_id=c.workspace_id AND e.provider_namespace='jira.local' AND e.external_principal_kind='EXTERNAL_HUMAN'
       AND e.external_principal_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'
       AND e.state='VERIFIED' AND e.revoked_at IS NULL AND e.verified_at IS NOT NULL
       AND e.verification_evidence_hash ~ '^sha256:[0-9a-f]{64}$'
       AND EXISTS (SELECT 1 FROM operational_bindings b
         JOIN operational_projection_revisions p ON (p.workspace_id,p.project_id,p.id)=(b.workspace_id,b.project_id,b.current_projection_revision_id)
         JOIN work_items w ON (w.workspace_id,w.project_id,w.id)=(b.workspace_id,b.project_id,b.work_item_id)
         WHERE b.workspace_id=c.workspace_id AND b.project_id=c.project_id
           AND b.connection_header_id=e.connection_header_id AND b.adapter_family='jira-dc-10-v2' AND b.external_entity_type='REQUEST'
           AND w.classification_key IN ('PUBLIC','INTERNAL')
           AND p.authority_snapshot->'assignee'->>'externalPrincipalId'=e.external_principal_id)
     RETURNING c.request_kind,e.external_principal_id,e.connection_header_id`,
      [
        input.clarificationId,
        devQaWorkspaceId,
        devQaProjectId,
        input.principalId,
        input.authorId,
        input.bindingId,
        input.channelId,
        input.promptPostId,
        input.replyPostId,
      ],
    ),
  );
  if (rows.length !== 1) return null;
  return {
    kind: rows[0]!.request_kind,
    login: rows[0]!.external_principal_id,
    connectionId: rows[0]!.connection_header_id,
  };
}

export async function isDevMmClarificationActive(
  manager: EntityManager,
  env: Readonly<Record<string, string | undefined>>,
  input: Readonly<{
    authorId: string;
    principalId: string;
    clarificationId: string;
    channelId: string;
    promptPostId: string;
  }>,
): Promise<boolean> {
  if (!manager.queryRunner?.isTransactionActive)
    throw new Error("DEV_MM_CLARIFICATION_TRANSACTION_REQUIRED");
  if (
    !mmId.test(input.authorId) ||
    !uuid.test(input.principalId) ||
    !uuid.test(input.clarificationId) ||
    !mmId.test(input.channelId) ||
    !mmId.test(input.promptPostId)
  )
    throw new Error("DEV_MM_CLARIFICATION_INPUT_INVALID");
  const authority = await currentDevMmPollReadAuthority(manager, env, input.authorId);
  if (authority.state !== "ALLOWED" || authority.principalId !== input.principalId) return false;
  const rows = (await manager.query(
    `SELECT id FROM dev_mm_clarifications
     WHERE workspace_id=$1 AND project_id=$2 AND id=$3 AND author_mm_user_id=$4
       AND principal_id=$5 AND dm_channel_id=$6 AND prompt_post_id=$7
       AND state='PENDING' AND expires_at>clock_timestamp() FOR SHARE`,
    [
      devQaWorkspaceId,
      devQaProjectId,
      input.clarificationId,
      input.authorId,
      input.principalId,
      input.channelId,
      input.promptPostId,
    ],
  )) as unknown[];
  return rows.length === 1;
}

export async function isDevMmClarificationPromptAllowed(
  manager: EntityManager,
  env: Readonly<Record<string, string | undefined>>,
  input: Readonly<{
    authorId: string;
    principalId: string;
    clarificationId: string;
    postId: string;
  }>,
): Promise<boolean> {
  if (!manager.queryRunner?.isTransactionActive)
    throw new Error("DEV_MM_CLARIFICATION_TRANSACTION_REQUIRED");
  if (
    !mmId.test(input.authorId) ||
    !uuid.test(input.principalId) ||
    !uuid.test(input.clarificationId) ||
    !mmId.test(input.postId)
  )
    throw new Error("DEV_MM_CLARIFICATION_INPUT_INVALID");
  const authority = await currentDevMmPollReadAuthority(manager, env, input.authorId);
  if (authority.state !== "ALLOWED" || authority.principalId !== input.principalId) return false;
  const records = (await manager.query(
    `SELECT candidate_binding_ids FROM dev_mm_clarifications
     WHERE workspace_id=$1 AND project_id=$2 AND id=$3 AND author_mm_user_id=$4 AND principal_id=$5
       AND source_post_id=$6 AND state='PENDING' AND expires_at>clock_timestamp()
       AND dm_channel_id IS NULL AND prompt_post_id IS NULL FOR SHARE`,
    [
      devQaWorkspaceId,
      devQaProjectId,
      input.clarificationId,
      input.authorId,
      input.principalId,
      input.postId,
    ],
  )) as { candidate_binding_ids: string[] }[];
  if (records.length !== 1) return false;
  const candidates = records[0]!.candidate_binding_ids;
  if (!Array.isArray(candidates) || candidates.length < 2 || candidates.length > 10) return false;
  const bindings = (await manager.query(
    `SELECT id FROM external_principal_bindings WHERE workspace_id=$1 AND id=ANY($2::uuid[])
       AND provider_namespace='jira.local' AND external_principal_kind='EXTERNAL_HUMAN'
       AND state='VERIFIED' AND revoked_at IS NULL AND verified_at IS NOT NULL
       AND verification_evidence_hash ~ '^sha256:[0-9a-f]{64}$' FOR SHARE`,
    [devQaWorkspaceId, candidates],
  )) as unknown[];
  if (bindings.length !== candidates.length) return false;
  const classifications = await candidateClassifications(manager, candidates);
  if (!classifications) return false;
  const rechecked = await currentDevMmPollReadAuthority(
    manager,
    env,
    input.authorId,
    classifications,
  );
  return rechecked.state === "ALLOWED" && rechecked.principalId === input.principalId;
}
