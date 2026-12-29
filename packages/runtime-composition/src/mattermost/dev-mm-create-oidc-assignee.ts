import type { EntityManager } from "typeorm";

import type { DevMmCreateAssignee } from "../jira/dev-mm-create-fields.ts";

export async function resolveDevMmCreateOidcAssignee(input: {
  manager: EntityManager;
  workspaceId: string;
  connectionId: string;
  providerNamespace: string;
  issuer: string;
  principalId: string;
  authorize: () => Promise<boolean>;
  jiraUserIsActive: (login: string) => Promise<boolean>;
}): Promise<{ state: "DENIED" | "NOT_FOUND" | "UNBOUND" } | { state: "OK"; assignee: DevMmCreateAssignee }> {
  if (!input.workspaceId || !input.connectionId || !input.providerNamespace || !input.issuer.startsWith("https://") ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(input.principalId))
    throw new Error("DEV_MM_CREATE_ASSIGNEE_INPUT_INVALID");
  const read = async () => await input.manager.query(
    `SELECT p.username FROM platform_user_profiles p
     JOIN identities i ON i.id=p.principal_id AND i.kind='HUMAN' AND i.issuer=$3
     WHERE p.principal_id=$2 AND p.last_authenticated_at IS NOT NULL AND p.username<>i.subject
       AND EXISTS (SELECT 1 FROM workspace_memberships m WHERE m.principal_id=p.principal_id
         AND m.workspace_id=$1 AND m.state='ACTIVE' AND m.revoked_at IS NULL
         AND m.valid_from<=statement_timestamp() AND (m.valid_until IS NULL OR m.valid_until>statement_timestamp()))
       AND NOT EXISTS (SELECT 1 FROM platform_user_profiles other JOIN identities oi ON oi.id=other.principal_id
         WHERE oi.kind='HUMAN' AND oi.issuer=$3 AND other.principal_id<>p.principal_id
           AND lower(other.username)=lower(p.username))
       AND NOT EXISTS (SELECT 1 FROM external_principal_bindings e WHERE e.workspace_id=$1
         AND e.connection_header_id=$4 AND e.provider_namespace=$5 AND e.external_principal_kind='EXTERNAL_HUMAN'
         AND (e.principal_id=p.principal_id OR lower(e.external_principal_id)=lower(p.username))) LIMIT 2`,
    [input.workspaceId, input.principalId, input.issuer, input.connectionId, input.providerNamespace],
  ) as { username: unknown }[];
  if (!(await input.authorize())) return { state: "DENIED" };
  const rows = await read();
  if (!(await input.authorize())) return { state: "DENIED" };
  if (rows.length !== 1 || typeof rows[0]!.username !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(rows[0]!.username)) return { state: "UNBOUND" };
  const login = rows[0]!.username;
  const active = await input.jiraUserIsActive(login);
  if (!(await input.authorize())) return { state: "DENIED" };
  const current = await read();
  if (!(await input.authorize())) return { state: "DENIED" };
  if (current.length !== 1 || current[0]!.username !== login) return { state: "NOT_FOUND" };
  if (!active) return { state: "UNBOUND" };
  return { state: "OK", assignee: { principalId: input.principalId, jiraLogin: login } };
}
