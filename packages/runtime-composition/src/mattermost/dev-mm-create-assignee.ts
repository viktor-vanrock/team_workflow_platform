import type { EntityManager } from "typeorm";

import type { DevMmCreateAssignee } from "../jira/dev-mm-create-fields.ts";

export type DevMmCreateAssigneeCandidate = Readonly<{
  principalId: string;
  displayName: string;
  username: string;
  jiraBound: boolean;
}>;

export async function findDevMmCreateAssignees(input: {
  manager: EntityManager;
  workspaceId: string;
  connectionId: string;
  providerNamespace: string;
  query: string;
  authorize: () => Promise<boolean>;
}): Promise<
  | { state: "DENIED" | "TOO_MANY" }
  | { state: "OK"; candidates: readonly DevMmCreateAssigneeCandidate[] }
> {
  if (
    typeof input.query !== "string" ||
    input.query.trim().length < 2 ||
    input.query.length > 128 ||
    /[\p{Cc}\p{Cf}]/u.test(input.query) ||
    !input.workspaceId ||
    !input.connectionId ||
    !input.providerNamespace
  ) throw new Error("DEV_MM_CREATE_ASSIGNEE_INPUT_INVALID");
  if (!(await input.authorize())) return { state: "DENIED" };
  const rows = (await input.manager.query(
    `SELECT p.principal_id::text AS principal_id,p.display_name,p.username,
      count(e.id)::int AS binding_count
     FROM platform_user_profiles p
     JOIN identities i ON i.id=p.principal_id AND i.kind='HUMAN'
     LEFT JOIN external_principal_bindings e ON e.workspace_id=$1
       AND e.principal_id=p.principal_id AND e.connection_header_id=$2 AND e.provider_namespace=$3
       AND e.external_principal_kind='EXTERNAL_HUMAN' AND e.state='VERIFIED'
       AND e.revoked_at IS NULL AND e.verified_at IS NOT NULL
       AND e.verification_evidence_hash ~ '^sha256:[0-9a-f]{64}$'
     WHERE EXISTS (SELECT 1 FROM workspace_memberships m WHERE m.principal_id=p.principal_id
       AND m.workspace_id=$1 AND m.state='ACTIVE' AND m.revoked_at IS NULL
       AND m.valid_from<=statement_timestamp() AND (m.valid_until IS NULL OR m.valid_until>statement_timestamp()))
       AND (strpos(lower(p.display_name),lower($4))>0 OR strpos(lower(p.username),lower($4))>0)
     GROUP BY p.principal_id,p.display_name,p.username
     ORDER BY lower(p.display_name),p.principal_id LIMIT 11`,
    [input.workspaceId, input.connectionId, input.providerNamespace, input.query.trim()],
  )) as { principal_id: string; display_name: string; username: string; binding_count: number }[];
  if (!(await input.authorize())) return { state: "DENIED" };
  if (rows.length > 10) return { state: "TOO_MANY" };
  if (rows.some((row) =>
    typeof row.principal_id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(row.principal_id) ||
    typeof row.display_name !== "string" || !row.display_name.trim() || row.display_name.length > 256 ||
    typeof row.username !== "string" || !row.username.trim() || row.username.length > 256 ||
    !Number.isSafeInteger(row.binding_count) || row.binding_count < 0 || row.binding_count > 1,
  )) throw new Error("DEV_MM_CREATE_ASSIGNEE_RESPONSE_INVALID");
  return {
    state: "OK",
    candidates: rows.map((row) => ({
      principalId: row.principal_id,
      displayName: row.display_name,
      username: row.username,
      jiraBound: row.binding_count === 1,
    })),
  };
}

export async function resolveDevMmCreateAssignee(input: {
  manager: EntityManager;
  workspaceId: string;
  connectionId: string;
  providerNamespace: string;
  principalId: string;
  authorize: () => Promise<boolean>;
}): Promise<
  | { state: "DENIED" | "NOT_FOUND" | "UNBOUND" }
  | { state: "OK"; assignee: DevMmCreateAssignee }
> {
  if (typeof input.principalId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(input.principalId) ||
    !input.workspaceId || !input.connectionId || !input.providerNamespace)
    throw new Error("DEV_MM_CREATE_ASSIGNEE_INPUT_INVALID");
  if (!(await input.authorize())) return { state: "DENIED" };
  const rows = (await input.manager.query(
    `SELECT e.external_principal_id FROM platform_user_profiles p
     JOIN identities i ON i.id=p.principal_id AND i.kind='HUMAN'
     LEFT JOIN external_principal_bindings e ON e.workspace_id=$1
       AND e.principal_id=p.principal_id AND e.connection_header_id=$2 AND e.provider_namespace=$3
       AND e.external_principal_kind='EXTERNAL_HUMAN' AND e.state='VERIFIED'
       AND e.revoked_at IS NULL AND e.verified_at IS NOT NULL
       AND e.verification_evidence_hash ~ '^sha256:[0-9a-f]{64}$'
     WHERE p.principal_id=$4 AND EXISTS (SELECT 1 FROM workspace_memberships m
       WHERE m.principal_id=p.principal_id AND m.workspace_id=$1 AND m.state='ACTIVE'
         AND m.revoked_at IS NULL AND m.valid_from<=statement_timestamp()
         AND (m.valid_until IS NULL OR m.valid_until>statement_timestamp())) LIMIT 2`,
    [input.workspaceId, input.connectionId, input.providerNamespace, input.principalId],
  )) as { external_principal_id: string | null }[];
  if (!(await input.authorize())) return { state: "DENIED" };
  if (rows.length === 0) return { state: "NOT_FOUND" };
  if (rows.length !== 1) throw new Error("DEV_MM_CREATE_ASSIGNEE_RESPONSE_INVALID");
  const login = rows[0]!.external_principal_id;
  if (login === null) return { state: "UNBOUND" };
  if (typeof login !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(login))
    throw new Error("DEV_MM_CREATE_ASSIGNEE_RESPONSE_INVALID");
  return { state: "OK", assignee: { principalId: input.principalId, jiraLogin: login } };
}
