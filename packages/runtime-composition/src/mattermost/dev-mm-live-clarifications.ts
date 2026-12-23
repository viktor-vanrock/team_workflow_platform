import { randomUUID } from "node:crypto";

import type { DataSource, EntityManager } from "typeorm";

import { devQaProjectId, devQaWorkspaceId } from "../pilot/dev-qa-config.ts";
import { currentDevMmPollReadAuthority } from "./dev-mm-poll-read-authority.ts";

export type DevMmLiveClarificationCandidate = {
  bindingId: string;
  connectionId: string;
  login: string;
  displayName: string;
};

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu;
const mmId = /^[a-z0-9]{26}$/u;

export async function createDevMmLiveClarification(
  manager: EntityManager,
  env: Readonly<Record<string, string | undefined>>,
  input: {
    authorId: string;
    postId: string;
    principalId: string;
    kind: "ASSIGNED_LIST" | "ASSIGNED_COUNT";
    candidates: readonly DevMmLiveClarificationCandidate[];
  },
): Promise<string | null> {
  if (!manager.queryRunner?.isTransactionActive)
    throw new Error("DEV_MM_CLARIFICATION_TRANSACTION_REQUIRED");
  const ids = input.candidates.map((candidate) => candidate.bindingId);
  if (
    !mmId.test(input.authorId) ||
    !mmId.test(input.postId) ||
    !uuid.test(input.principalId) ||
    !["ASSIGNED_LIST", "ASSIGNED_COUNT"].includes(input.kind) ||
    ids.length < 2 ||
    ids.length > 10 ||
    new Set(ids.map((id) => id.toLowerCase())).size !== ids.length ||
    input.candidates.some(
      (candidate) =>
        !uuid.test(candidate.bindingId) ||
        !uuid.test(candidate.connectionId) ||
        !/^[a-z0-9][a-z0-9._-]{0,127}$/iu.test(candidate.login) ||
        !candidate.displayName.trim() ||
        candidate.displayName.length > 128 ||
        /[\p{C}@`*_~[\]\\<>!#|]/u.test(candidate.displayName),
    )
  )
    throw new Error("DEV_MM_CLARIFICATION_INPUT_INVALID");
  await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
    `dev-mm-clarification:${devQaWorkspaceId}:${devQaProjectId}:${input.authorId}`,
  ]);
  const authority = await currentDevMmPollReadAuthority(manager, env, input.authorId);
  if (authority.state !== "ALLOWED" || authority.principalId !== input.principalId) return null;
  const rows = (await manager.query(
    `SELECT b.id::text AS id,b.connection_header_id::text AS connection_id,w.classification_key
     FROM operational_bindings b
     JOIN work_items w ON (w.workspace_id,w.project_id,w.id)=(b.workspace_id,b.project_id,b.work_item_id)
     WHERE b.workspace_id=$1 AND b.project_id=$2 AND b.id=ANY($3::uuid[])
       AND b.adapter_family='jira-dc-10-v2' AND b.external_entity_type='REQUEST'
       AND w.classification_key IN ('PUBLIC','INTERNAL')
     ORDER BY b.id FOR SHARE OF b,w`,
    [devQaWorkspaceId, devQaProjectId, ids],
  )) as { id: string; connection_id: string; classification_key: string }[];
  if (
    rows.length !== ids.length ||
    input.candidates.some(
      (candidate) =>
        !rows.some(
          (row) => row.id === candidate.bindingId && row.connection_id === candidate.connectionId,
        ),
    )
  )
    return null;
  const rechecked = await currentDevMmPollReadAuthority(
    manager,
    env,
    input.authorId,
    rows.map((row) => row.classification_key),
  );
  if (rechecked.state !== "ALLOWED" || rechecked.principalId !== authority.principalId) return null;
  await manager.query(
    `UPDATE dev_mm_clarifications SET state=CASE WHEN expires_at<=clock_timestamp() THEN 'EXPIRED' ELSE 'CANCELLED' END,candidate_snapshots=NULL,updated_at=clock_timestamp()
     WHERE workspace_id=$1 AND project_id=$2 AND author_mm_user_id=$3 AND state='PENDING'`,
    [devQaWorkspaceId, devQaProjectId, input.authorId],
  );
  const id = randomUUID();
  await manager.query(
    `INSERT INTO dev_mm_clarifications(id,workspace_id,project_id,principal_id,author_mm_user_id,source_post_id,request_kind,candidate_binding_ids,candidate_snapshots,created_at,expires_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8::uuid[],$9::jsonb,statement_timestamp(),statement_timestamp()+interval '10 minutes')`,
    [id, devQaWorkspaceId, devQaProjectId, input.principalId, input.authorId, input.postId, input.kind, ids, JSON.stringify(input.candidates)],
  );
  return id;
}

export async function resolveDevMmLiveClarificationChoice(
  manager: EntityManager,
  env: Readonly<Record<string, string | undefined>>,
  input: {
    clarificationId: string;
    principalId: string;
    authorId: string;
    channelId: string;
    promptPostId: string;
    bindingId: string;
    state?: "PENDING" | "PROCESSING";
    responseState?: "NOT_STARTED" | "IN_FLIGHT";
    replyPostId?: string;
  },
): Promise<(DevMmLiveClarificationCandidate & { externalEntityId: string }) | null> {
  if (!manager.queryRunner?.isTransactionActive)
    throw new Error("DEV_MM_CLARIFICATION_TRANSACTION_REQUIRED");
  if (
    !uuid.test(input.clarificationId) ||
    !uuid.test(input.principalId) ||
    !uuid.test(input.bindingId) ||
    !mmId.test(input.authorId) ||
    !mmId.test(input.channelId) ||
    !mmId.test(input.promptPostId) ||
    (input.replyPostId !== undefined && !mmId.test(input.replyPostId))
  )
    throw new Error("DEV_MM_CLARIFICATION_INPUT_INVALID");
  const authority = await currentDevMmPollReadAuthority(manager, env, input.authorId);
  if (authority.state !== "ALLOWED" || authority.principalId !== input.principalId) return null;
  const rows = (await manager.query(
    `SELECT b.id::text AS binding_id,b.connection_header_id AS connection_id,b.external_entity_id,
            w.classification_key,choice.value->>'login' AS login,choice.value->>'displayName' AS display_name
     FROM dev_mm_clarifications c
     CROSS JOIN LATERAL jsonb_array_elements(c.candidate_snapshots) WITH ORDINALITY AS choice(value,ordinality)
     JOIN operational_bindings b ON b.id=$6 AND b.workspace_id=c.workspace_id AND b.project_id=c.project_id
     JOIN work_items w ON (w.workspace_id,w.project_id,w.id)=(b.workspace_id,b.project_id,b.work_item_id)
     WHERE c.id=$1 AND c.workspace_id=$2 AND c.project_id=$3 AND c.principal_id=$4 AND c.author_mm_user_id=$5
       AND c.state=$9 AND c.expires_at>clock_timestamp() AND c.dm_channel_id=$7 AND c.prompt_post_id=$8
       AND (c.state='PENDING' OR (c.selected_binding_id=$6 AND c.response_state=$10))
       AND (c.state='PENDING' OR ($11::text IS NOT NULL AND c.reply_post_id=$11))
       AND c.candidate_binding_ids[choice.ordinality::integer]=b.id
       AND choice.value->>'bindingId'=b.id::text AND choice.value->>'connectionId'=b.connection_header_id
       AND b.adapter_family='jira-dc-10-v2' AND b.external_entity_type='REQUEST'
       AND w.classification_key IN ('PUBLIC','INTERNAL') FOR SHARE OF c,b,w`,
    [input.clarificationId, devQaWorkspaceId, devQaProjectId, input.principalId, input.authorId,
      input.bindingId, input.channelId, input.promptPostId, input.state ?? "PENDING", input.responseState ?? "NOT_STARTED", input.replyPostId ?? null],
  )) as {
    binding_id: string;
    connection_id: string;
    external_entity_id: string;
    classification_key: string;
    login: string;
    display_name: string;
  }[];
  if (rows.length !== 1) return null;
  const row = rows[0]!;
  if (
    typeof row.login !== "string" ||
    !/^[a-z0-9][a-z0-9._-]{0,127}$/iu.test(row.login) ||
    typeof row.display_name !== "string" ||
    !row.display_name.trim() ||
    row.display_name.length > 128 ||
    /[\p{C}@`*_~[\]\\<>!#|]/u.test(row.display_name)
  )
    return null;
  const rechecked = await currentDevMmPollReadAuthority(manager, env, input.authorId, [row.classification_key]);
  if (rechecked.state !== "ALLOWED" || rechecked.principalId !== authority.principalId) return null;
  return {
    bindingId: row.binding_id,
    connectionId: row.connection_id,
    externalEntityId: row.external_entity_id,
    login: row.login,
    displayName: row.display_name,
  };
}

export async function consumeDevMmLiveClarification(input: {
  source: DataSource;
  env: Readonly<Record<string, string | undefined>>;
  clarificationId: string;
  principalId: string;
  authorId: string;
  channelId: string;
  promptPostId: string;
  bindingId: string;
  replyPostId: string;
  readIdentity: (target: {
    connectionId: string;
    externalEntityId: string;
  }) => Promise<{ login: string; displayName: string | null } | null>;
  renew?: () => Promise<void>;
}): Promise<{ kind: "ASSIGNED_LIST" | "ASSIGNED_COUNT"; candidate: DevMmLiveClarificationCandidate } | null> {
  if (!mmId.test(input.replyPostId) || input.replyPostId === input.promptPostId)
    throw new Error("DEV_MM_CLARIFICATION_INPUT_INVALID");
  const initial = await input.source.transaction((manager) =>
    resolveDevMmLiveClarificationChoice(manager, input.env, input),
  );
  if (!initial) return null;
  await input.renew?.();
  let identity: Awaited<ReturnType<typeof input.readIdentity>>;
  try {
    identity = await input.readIdentity({
      connectionId: initial.connectionId,
      externalEntityId: initial.externalEntityId,
    });
  } catch {
    return null;
  }
  if (!identity || identity.login !== initial.login || identity.displayName !== initial.displayName)
    return null;
  return await input.source.transaction(async (manager) => {
    await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `dev-mm-live-choice:${input.clarificationId}`,
    ]);
    const current = await resolveDevMmLiveClarificationChoice(manager, input.env, input);
    if (!current || JSON.stringify(current) !== JSON.stringify(initial)) return null;
    const result = (await manager.query(
      `UPDATE dev_mm_clarifications SET state='PROCESSING',selected_binding_id=$6,reply_post_id=$9,updated_at=clock_timestamp()
       WHERE id=$1 AND workspace_id=$2 AND project_id=$3 AND principal_id=$4 AND author_mm_user_id=$5
         AND state='PENDING' AND expires_at>clock_timestamp() AND $6=ANY(candidate_binding_ids)
         AND dm_channel_id=$7 AND prompt_post_id=$8 AND candidate_snapshots IS NOT NULL
       RETURNING request_kind`,
      [input.clarificationId, devQaWorkspaceId, devQaProjectId, input.principalId, input.authorId,
        input.bindingId, input.channelId, input.promptPostId, input.replyPostId],
    )) as unknown[];
    const rows = (Array.isArray(result[0]) ? result[0] : result) as { request_kind: "ASSIGNED_LIST" | "ASSIGNED_COUNT" }[];
    if (rows.length !== 1 || !["ASSIGNED_LIST", "ASSIGNED_COUNT"].includes(rows[0]!.request_kind))
      return null;
    return {
      kind: rows[0]!.request_kind,
      candidate: {
        bindingId: current.bindingId,
        connectionId: current.connectionId,
        login: current.login,
        displayName: current.displayName,
      },
    };
  });
}

async function loadLivePrompt(
  manager: EntityManager,
  env: Readonly<Record<string, string | undefined>>,
  input: { clarificationId: string; principalId: string; authorId: string; postId: string },
): Promise<(DevMmLiveClarificationCandidate & { externalEntityId: string })[] | null> {
  const authority = await currentDevMmPollReadAuthority(manager, env, input.authorId);
  if (authority.state !== "ALLOWED" || authority.principalId !== input.principalId) return null;
  const rows = (await manager.query(
    `SELECT b.id::text AS binding_id,b.connection_header_id AS connection_id,b.external_entity_id,
            w.classification_key,choice.value->>'login' AS login,choice.value->>'displayName' AS display_name,
            cardinality(c.candidate_binding_ids) AS candidate_count
     FROM dev_mm_clarifications c
     CROSS JOIN LATERAL jsonb_array_elements(c.candidate_snapshots) WITH ORDINALITY AS choice(value,ordinality)
     JOIN operational_bindings b ON b.id=c.candidate_binding_ids[choice.ordinality::integer]
       AND b.workspace_id=c.workspace_id AND b.project_id=c.project_id
     JOIN work_items w ON (w.workspace_id,w.project_id,w.id)=(b.workspace_id,b.project_id,b.work_item_id)
     WHERE c.id=$1 AND c.workspace_id=$2 AND c.project_id=$3 AND c.principal_id=$4 AND c.author_mm_user_id=$5
       AND c.source_post_id=$6 AND c.state='PENDING' AND c.expires_at>clock_timestamp()
       AND c.dm_channel_id IS NULL AND c.prompt_post_id IS NULL
       AND choice.value->>'bindingId'=b.id::text AND choice.value->>'connectionId'=b.connection_header_id
       AND b.adapter_family='jira-dc-10-v2' AND b.external_entity_type='REQUEST'
       AND w.classification_key IN ('PUBLIC','INTERNAL')
     ORDER BY choice.ordinality FOR SHARE OF c,b,w`,
    [input.clarificationId, devQaWorkspaceId, devQaProjectId, input.principalId, input.authorId, input.postId],
  )) as {
    binding_id: string;
    connection_id: string;
    external_entity_id: string;
    classification_key: string;
    login: string;
    display_name: string;
    candidate_count: number;
  }[];
  if (
    rows.length < 2 ||
    rows.length > 10 ||
    rows.some((row) =>
      row.candidate_count !== rows.length ||
      typeof row.login !== "string" ||
      !/^[a-z0-9][a-z0-9._-]{0,127}$/iu.test(row.login) ||
      typeof row.display_name !== "string" ||
      !row.display_name.trim() ||
      row.display_name.length > 128 ||
      /[\p{C}@`*_~[\]\\<>!#|]/u.test(row.display_name),
    )
  )
    return null;
  const checked = await currentDevMmPollReadAuthority(manager, env, input.authorId, rows.map((row) => row.classification_key));
  if (checked.state !== "ALLOWED" || checked.principalId !== authority.principalId) return null;
  return rows.map((row) => ({
    bindingId: row.binding_id,
    connectionId: row.connection_id,
    externalEntityId: row.external_entity_id,
    login: row.login,
    displayName: row.display_name,
  }));
}

export async function isDevMmLiveClarificationPromptAllowed(input: {
  source: DataSource;
  env: Readonly<Record<string, string | undefined>>;
  clarificationId: string;
  principalId: string;
  authorId: string;
  postId: string;
  readIdentity: (target: { connectionId: string; externalEntityId: string }) => Promise<{ login: string; displayName: string | null } | null>;
  renew?: () => Promise<void>;
}): Promise<boolean> {
  if (!uuid.test(input.clarificationId) || !uuid.test(input.principalId) || !mmId.test(input.authorId) || !mmId.test(input.postId))
    throw new Error("DEV_MM_CLARIFICATION_INPUT_INVALID");
  const load = async () => await input.source.transaction((manager) => loadLivePrompt(manager, input.env, input));
  const initial = await load();
  if (!initial) return false;
  const snapshot = JSON.stringify(initial);
  for (const candidate of initial) {
    await input.renew?.();
    let current: Awaited<ReturnType<typeof input.readIdentity>>;
    try {
      current = await input.readIdentity({ connectionId: candidate.connectionId, externalEntityId: candidate.externalEntityId });
    } catch {
      return false;
    }
    if (!current || current.login !== candidate.login || current.displayName !== candidate.displayName) return false;
    const checked = await load();
    if (!checked || JSON.stringify(checked) !== snapshot) return false;
  }
  return true;
}
