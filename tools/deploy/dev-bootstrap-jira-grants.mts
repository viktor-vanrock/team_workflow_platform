import { randomUUID } from "node:crypto";

import type { DataSource, EntityManager } from "typeorm";

import {
  createProjectEntitlementRevision,
  type ProjectEntitlementRevision,
} from "../../packages/platform-core/src/index.ts";
import { ProjectEntitlementRepository } from "../../packages/platform-persistence-typeorm/src/index.ts";
import { devGitLabEnabled } from "../../packages/runtime-composition/src/pilot/dev-gitlab-network.ts";
import { devBootstrapProjectId, devBootstrapWorkspaceId } from "./dev-bootstrap-policies.mts";

const jiraGrant = {
  membershipId: "82d3b226-9328-4b6e-b67b-0a291b45f311",
  roleId: "82d3b226-9328-4b6e-b67b-0a291b45f312",
  entitlementId: "82d3b226-9328-4b6e-b67b-0a291b45f313",
  permissions: ["integration.validate", "work-item.create"],
  subject: "dev-jira-connector",
  reason: "Dev Jira connector demo read and create",
  action: "runtime-bootstrap.jira-grants.create",
};
const jiraAssignmentGrant = {
  roleId: "82d3b226-9328-4b6e-b67b-0a291b45f342",
  entitlementId: "82d3b226-9328-4b6e-b67b-0a291b45f343",
  roleKey: "dev-jira-connector-assignment",
  permissions: ["work-item.assign"],
};
const mattermostGrant = {
  membershipId: "82d3b226-9328-4b6e-b67b-0a291b45f321",
  roleId: "82d3b226-9328-4b6e-b67b-0a291b45f322",
  entitlementId: "82d3b226-9328-4b6e-b67b-0a291b45f323",
  permissions: ["notification.send"],
  subject: "dev-mattermost-connector",
  reason: "Dev Mattermost connector demo notification write",
  action: "runtime-bootstrap.mattermost-grants.create",
};
const gitlabGrant = {
  membershipId: "82d3b226-9328-4b6e-b67b-0a291b45f331",
  roleId: "82d3b226-9328-4b6e-b67b-0a291b45f332",
  entitlementId: "82d3b226-9328-4b6e-b67b-0a291b45f333",
  permissions: ["work-item.read"],
  subject: "dev-gitlab-read-connector",
  reason: "Dev GitLab connector demo read",
  action: "runtime-bootstrap.gitlab-read-grants.create",
};

type GrantRow = {
  id: string;
  workspace_id: string;
  project_id?: string | null;
  principal_id: string;
  valid_from: Date;
  valid_until: Date | null;
  revoked_at: Date | null;
  row_version: string | number;
  state?: string;
  role_key?: string;
  effect?: string;
  permissions?: string[];
  classification_ceiling_key?: string;
  project_access_scope?: string;
  current_version?: number;
};

type GrantInput = Readonly<{
  workspaceId: string;
  projectId: string;
  principalId: string;
  actorId: string;
  validUntil: string;
  env: NodeJS.ProcessEnv;
}>;

export async function ensureDevJiraConnectorGrants(
  source: DataSource,
  manager: EntityManager,
  input: GrantInput,
) {
  if (
    input.env.AWP_DEV_MM_JIRA_ASSIGN_ENABLED === "true" &&
    input.env.AWP_DEV_MM_JIRA_CREATE_ENABLED !== "true"
  )
    throw new Error("DEV_RUNTIME_BOOTSTRAP_QA_GRANTS_INVALID");
  await ensureDevConnectorGrants(source, manager, input, jiraGrant);
  await ensureDevJiraAssignmentGrant(source, manager, input);
}

export async function ensureDevMattermostConnectorGrants(
  source: DataSource,
  manager: EntityManager,
  input: GrantInput,
) {
  if (input.env.AWP_DEV_MATTERMOST_ENABLED !== "true")
    throw new Error("DEV_RUNTIME_BOOTSTRAP_QA_GRANTS_INVALID");
  return ensureDevConnectorGrants(source, manager, input, mattermostGrant);
}

export async function ensureDevGitLabConnectorGrants(
  source: DataSource,
  manager: EntityManager,
  input: GrantInput,
) {
  if (!devGitLabEnabled(input.env, input))
    throw new Error("DEV_RUNTIME_BOOTSTRAP_QA_GRANTS_INVALID");
  return ensureDevConnectorGrants(source, manager, input, gitlabGrant);
}

async function ensureDevJiraAssignmentGrant(
  source: DataSource,
  manager: EntityManager,
  input: GrantInput,
) {
  const grant = jiraAssignmentGrant;
  const enabled = input.env.AWP_DEV_MM_JIRA_ASSIGN_ENABLED === "true";
  const roles = (await manager.query(
    "SELECT id,workspace_id,project_id,principal_id,role_key,effect,permissions,valid_from,valid_until,revoked_at,row_version,project_access_scope,classification_ceiling_key FROM role_assignments WHERE id=$1 FOR UPDATE",
    [grant.roleId],
  )) as GrantRow[];
  const rows = (await manager.query(
    `SELECT e.*,h.current_version AS header_version,h.current_effect,h.current_permissions,h.classification_ceiling_key AS header_ceiling,
      h.valid_from AS header_valid_from,h.valid_until AS header_valid_until,h.revoked_at AS header_revoked_at,h.row_version AS header_row_version,
      r.revision_id,r.semantic_body,r.content_hash FROM project_entitlements e
      JOIN project_entitlement_headers h ON h.entitlement_id=e.id AND h.workspace_id=e.workspace_id AND h.project_id=e.project_id AND h.principal_id=e.principal_id
      JOIN project_entitlement_revisions r ON r.entitlement_id=h.entitlement_id AND r.version=h.current_version
      WHERE e.id=$1 FOR UPDATE OF e,h`,
    [grant.entitlementId],
  )) as (GrantRow & {
    header_version: number;
    current_effect: string;
    current_permissions: string[];
    header_ceiling: string;
    header_valid_from: Date;
    header_valid_until: Date | null;
    header_revoked_at: Date | null;
    header_row_version: string | number;
    revision_id: string;
    semantic_body: ProjectEntitlementRevision;
    content_hash: string;
  })[];
  const headers = (await manager.query(
    "SELECT entitlement_id FROM project_entitlement_headers WHERE entitlement_id=$1 FOR UPDATE",
    [grant.entitlementId],
  )) as unknown[];
  const projections = (await manager.query(
    "SELECT id FROM project_entitlements WHERE id=$1 FOR UPDATE",
    [grant.entitlementId],
  )) as unknown[];
  if (
    roles.length > 1 ||
    rows.length > 1 ||
    headers.length > 1 ||
    projections.length > 1 ||
    roles.length !== rows.length ||
    rows.length !== headers.length ||
    rows.length !== projections.length
  )
    throw new Error("DEV_RUNTIME_BOOTSTRAP_QA_GRANTS_CONFLICT");
  const role = roles[0],
    row = rows[0];
  const sameDate = (left: Date | null, right: Date | null) =>
    (left?.getTime() ?? null) === (right?.getTime() ?? null);
  let active = false;
  if (role && row) {
    const revision = row.semantic_body;
    if (!revision || typeof revision !== "object")
      throw new Error("DEV_RUNTIME_BOOTSTRAP_QA_GRANTS_CONFLICT");
    const { contentHash: _contentHash, ...body } = revision;
    void _contentHash;
    let hash: string;
    try {
      hash = createProjectEntitlementRevision(body).contentHash;
    } catch {
      throw new Error("DEV_RUNTIME_BOOTSTRAP_QA_GRANTS_CONFLICT");
    }
    const permissionRows = (await manager.query(
      "SELECT permission_key FROM project_entitlement_permissions WHERE entitlement_id=$1 ORDER BY permission_key",
      [grant.entitlementId],
    )) as { permission_key: string }[];
    if (
      role.workspace_id !== input.workspaceId ||
      role.project_id !== input.projectId ||
      role.principal_id !== input.principalId ||
      role.role_key !== grant.roleKey ||
      role.effect !== "ALLOW" ||
      role.project_access_scope !== "SELECTED_PROJECTS" ||
      role.classification_ceiling_key !== "INTERNAL" ||
      JSON.stringify(role.permissions) !== JSON.stringify(grant.permissions) ||
      row.workspace_id !== input.workspaceId ||
      row.project_id !== input.projectId ||
      row.principal_id !== input.principalId ||
      row.effect !== "ALLOW" ||
      row.classification_ceiling_key !== "INTERNAL" ||
      row.header_ceiling !== "INTERNAL" ||
      row.current_effect !== "ALLOW" ||
      JSON.stringify(row.permissions) !== JSON.stringify(grant.permissions) ||
      JSON.stringify(row.current_permissions) !== JSON.stringify(grant.permissions) ||
      JSON.stringify(permissionRows.map((item) => item.permission_key)) !==
        JSON.stringify(grant.permissions) ||
      Number(role.row_version) !== row.header_version ||
      Number(row.row_version) !== row.header_version ||
      Number(row.header_row_version) !== row.header_version ||
      row.current_version !== row.header_version ||
      row.valid_until?.getTime() !== Date.parse(input.validUntil) ||
      row.valid_from.getTime() > Date.now() ||
      !sameDate(role.valid_from, row.valid_from) ||
      !sameDate(row.header_valid_from, row.valid_from) ||
      !sameDate(role.valid_until, row.valid_until) ||
      !sameDate(row.header_valid_until, row.valid_until) ||
      !sameDate(role.revoked_at, row.revoked_at) ||
      !sameDate(row.header_revoked_at, row.revoked_at) ||
      revision.revisionId !== row.revision_id ||
      revision.entitlementId !== grant.entitlementId ||
      revision.workspaceId !== input.workspaceId ||
      revision.projectId !== input.projectId ||
      revision.principalId !== input.principalId ||
      revision.version !== row.header_version ||
      revision.effect !== "ALLOW" ||
      revision.classificationCeilingKey !== "INTERNAL" ||
      JSON.stringify(revision.permissions) !== JSON.stringify(grant.permissions) ||
      revision.actor.kind !== "SERVICE" ||
      revision.actor.principalId !== input.actorId ||
      revision.actor.serviceKey !== "dev-runtime-bootstrap" ||
      !["GRANT", "REPLACE", "REVOKE"].includes(revision.operation) ||
      Date.parse(revision.validFrom) !== row.valid_from.getTime() ||
      revision.validUntil !== input.validUntil ||
      (revision.revokedAt ? Date.parse(revision.revokedAt) : null) !==
        (row.revoked_at?.getTime() ?? null) ||
      revision.contentHash !== row.content_hash ||
      hash !== row.content_hash ||
      (revision.operation === "REVOKE") !== Boolean(row.revoked_at)
    )
      throw new Error("DEV_RUNTIME_BOOTSTRAP_QA_GRANTS_CONFLICT");
    active = row.revoked_at === null;
  }
  if (active === enabled) return;
  const now = new Date().toISOString();
  const validFrom = row ? row.valid_from.toISOString() : now;
  if (!row) {
    await manager.query(
      "INSERT INTO role_assignments(id,workspace_id,project_id,principal_id,role_key,effect,permissions,valid_from,valid_until,project_access_scope,classification_ceiling_key) VALUES($1,$2,$3,$4,$5,'ALLOW',$6,$7,$8,'SELECTED_PROJECTS','INTERNAL')",
      [
        grant.roleId,
        input.workspaceId,
        input.projectId,
        input.principalId,
        grant.roleKey,
        JSON.stringify(grant.permissions),
        validFrom,
        input.validUntil,
      ],
    );
  } else {
    await manager.query(
      "UPDATE role_assignments SET revoked_at=$2,row_version=row_version+1 WHERE id=$1",
      [grant.roleId, enabled ? null : now],
    );
  }
  const correlationId = randomUUID();
  await new ProjectEntitlementRepository(source).appendInTransaction(
    manager,
    createProjectEntitlementRevision({
      revisionId: randomUUID(),
      entitlementId: grant.entitlementId,
      version: (row?.header_version ?? 0) + 1,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      principalId: input.principalId,
      operation: row ? (enabled ? "REPLACE" : "REVOKE") : "GRANT",
      effect: "ALLOW",
      permissions: grant.permissions,
      classificationCeilingKey: "INTERNAL",
      validFrom,
      validUntil: input.validUntil,
      ...(enabled ? {} : { revokedAt: now }),
      ...(row
        ? {
            previousRevisionRef: {
              id: row.revision_id,
              version: row.header_version,
              contentHash: row.content_hash as `sha256:${string}`,
            },
          }
        : {}),
      actor: { kind: "SERVICE", principalId: input.actorId, serviceKey: "dev-runtime-bootstrap" },
      reason: "Dev Jira connector assignment permission",
      correlationId,
      createdAt: now,
    }),
  );
}

async function ensureDevConnectorGrants(
  source: DataSource,
  manager: EntityManager,
  input: GrantInput,
  grant: typeof jiraGrant,
): Promise<void> {
  const { membershipId, roleId, entitlementId, permissions } = grant;
  if (
    input.env.AWP_ENVIRONMENT !== "NON_PROD" ||
    input.env.AWP_SUPERADMIN_ENVIRONMENT !== "dev" ||
    !manager.queryRunner?.isTransactionActive ||
    input.workspaceId !== devBootstrapWorkspaceId ||
    input.projectId !== devBootstrapProjectId ||
    !Number.isFinite(Date.parse(input.validUntil)) ||
    Date.parse(input.validUntil) <= Date.now()
  )
    throw new Error("DEV_RUNTIME_BOOTSTRAP_QA_GRANTS_INVALID");
  const identities = (await manager.query(
    "SELECT id,issuer,subject,kind FROM identities WHERE id=ANY($1::uuid[]) FOR SHARE",
    [[input.principalId, input.actorId]],
  )) as { id: string; issuer: string; subject: string; kind: string }[];
  if (
    identities.length !== 2 ||
    !identities.some(
      (row) =>
        row.id === input.principalId &&
        row.kind === "SERVICE" &&
        row.issuer === "urn:awp:bootstrap" &&
        row.subject === grant.subject,
    ) ||
    !identities.some(
      (row) =>
        row.id === input.actorId &&
        row.kind === "SERVICE" &&
        row.issuer === "urn:awp:bootstrap" &&
        row.subject === "dev-runtime-configuration",
    )
  )
    throw new Error("DEV_RUNTIME_BOOTSTRAP_JIRA_IDENTITY_CONFLICT");
  const scope = [input.workspaceId, input.projectId, input.principalId];
  const projects = (await manager.query(
    "SELECT p.state AS project_state,w.state AS workspace_state FROM projects p JOIN workspaces w ON w.id=p.workspace_id WHERE p.workspace_id=$1 AND p.id=$2 FOR SHARE OF p,w",
    scope.slice(0, 2),
  )) as { project_state: string; workspace_state: string }[];
  if (
    projects.length !== 1 ||
    projects[0]?.project_state !== "ACTIVE" ||
    projects[0]?.workspace_state !== "ACTIVE"
  )
    throw new Error("DEV_RUNTIME_BOOTSTRAP_QA_SCOPE_INACTIVE");

  const memberships = (await manager.query(
    "SELECT id,workspace_id,principal_id,state,valid_from,valid_until,revoked_at,row_version FROM workspace_memberships WHERE id=$1 OR principal_id=$2 FOR UPDATE",
    [membershipId, input.principalId],
  )) as GrantRow[];
  const allRoles = (await manager.query(
    "SELECT id,workspace_id,project_id,principal_id,role_key,effect,permissions,valid_from,valid_until,revoked_at,row_version,project_access_scope,classification_ceiling_key FROM role_assignments WHERE id=$1 OR principal_id=$2 FOR UPDATE",
    [roleId, input.principalId],
  )) as GrantRow[];
  const allEntitlements = (await manager.query(
    "SELECT id,workspace_id,project_id,principal_id,effect,permissions,classification_ceiling_key,valid_from,valid_until,revoked_at,row_version,current_version FROM project_entitlements WHERE id=$1 OR principal_id=$2 FOR UPDATE",
    [entitlementId, input.principalId],
  )) as GrantRow[];
  const roles =
    grant === jiraGrant
      ? allRoles.filter((row) => row.id !== jiraAssignmentGrant.roleId)
      : allRoles;
  const entitlements =
    grant === jiraGrant
      ? allEntitlements.filter((row) => row.id !== jiraAssignmentGrant.entitlementId)
      : allEntitlements;
  const platformRoles = (await manager.query(
    "SELECT role_key FROM platform_role_assignments WHERE principal_id=$1 AND revoked_at IS NULL FOR UPDATE",
    [input.principalId],
  )) as { role_key: string }[];
  if (platformRoles.length) throw new Error("DEV_RUNTIME_BOOTSTRAP_QA_GRANTS_CONFLICT");
  const counts = [memberships.length, roles.length, entitlements.length];
  if (counts.every((count) => count === 1)) {
    const matches = (row: GrantRow, id: string) =>
      row.id === id &&
      row.workspace_id === input.workspaceId &&
      row.principal_id === input.principalId &&
      Number(row.row_version) === 1 &&
      row.revoked_at === null &&
      row.valid_from.getTime() <= Date.now() &&
      row.valid_until?.getTime() === Date.parse(input.validUntil);
    const membership = memberships[0]!;
    const role = roles[0]!;
    const entitlement = entitlements[0]!;
    if (
      !matches(membership, membershipId) ||
      membership.state !== "ACTIVE" ||
      !matches(role, roleId) ||
      role.project_id !== input.projectId ||
      role.role_key !== grant.subject ||
      role.effect !== "ALLOW" ||
      role.project_access_scope !== "SELECTED_PROJECTS" ||
      role.classification_ceiling_key !== "INTERNAL" ||
      JSON.stringify(role.permissions) !== JSON.stringify(permissions) ||
      !matches(entitlement, entitlementId) ||
      entitlement.project_id !== input.projectId ||
      entitlement.effect !== "ALLOW" ||
      entitlement.classification_ceiling_key !== "INTERNAL" ||
      entitlement.current_version !== 1 ||
      JSON.stringify(entitlement.permissions) !== JSON.stringify(permissions)
    )
      throw new Error("DEV_RUNTIME_BOOTSTRAP_QA_GRANTS_CONFLICT");
    const stored = (await manager.query(
      "SELECT h.current_version,h.current_effect,h.current_permissions,h.classification_ceiling_key,h.valid_from,h.valid_until,h.revoked_at,h.row_version,r.semantic_body,r.content_hash FROM project_entitlement_headers h JOIN project_entitlement_revisions r ON r.entitlement_id=h.entitlement_id AND r.version=h.current_version WHERE h.entitlement_id=$1 AND h.workspace_id=$2 AND h.project_id=$3 AND h.principal_id=$4",
      [entitlementId, ...scope],
    )) as {
      current_version: number;
      current_effect: string;
      current_permissions: string[];
      classification_ceiling_key: string;
      valid_from: Date;
      valid_until: Date | null;
      revoked_at: Date | null;
      row_version: string | number;
      semantic_body: ProjectEntitlementRevision;
      content_hash: string;
    }[];
    const permissionRows = (await manager.query(
      "SELECT permission_key FROM project_entitlement_permissions WHERE entitlement_id=$1 ORDER BY permission_key",
      [entitlementId],
    )) as { permission_key: string }[];
    const revision = stored[0]?.semantic_body;
    let calculatedHash = "";
    if (revision) {
      const { contentHash: _contentHash, ...body } = revision;
      void _contentHash;
      try {
        calculatedHash = createProjectEntitlementRevision(body).contentHash;
      } catch {
        throw new Error("DEV_RUNTIME_BOOTSTRAP_QA_GRANTS_CONFLICT");
      }
    }
    if (
      stored.length !== 1 ||
      stored[0]?.current_version !== 1 ||
      stored[0].current_effect !== "ALLOW" ||
      stored[0].classification_ceiling_key !== "INTERNAL" ||
      stored[0].revoked_at !== null ||
      Number(stored[0].row_version) !== 1 ||
      stored[0].valid_from.getTime() !== entitlement.valid_from.getTime() ||
      stored[0].valid_until?.getTime() !== Date.parse(input.validUntil) ||
      JSON.stringify(stored[0].current_permissions) !== JSON.stringify(permissions) ||
      !revision ||
      revision.contentHash !== stored[0].content_hash ||
      calculatedHash !== stored[0].content_hash ||
      revision.workspaceId !== input.workspaceId ||
      revision.projectId !== input.projectId ||
      revision.principalId !== input.principalId ||
      revision.entitlementId !== entitlementId ||
      revision.version !== 1 ||
      revision.operation !== "GRANT" ||
      revision.effect !== "ALLOW" ||
      revision.classificationCeilingKey !== "INTERNAL" ||
      revision.validUntil !== input.validUntil ||
      Date.parse(revision.validFrom) !== entitlement.valid_from.getTime() ||
      revision.revokedAt !== undefined ||
      JSON.stringify(revision.permissions) !== JSON.stringify(permissions) ||
      JSON.stringify(permissionRows.map((row) => row.permission_key)) !==
        JSON.stringify(permissions)
    )
      throw new Error("DEV_RUNTIME_BOOTSTRAP_QA_GRANTS_CONFLICT");
    return;
  }
  if (counts.some((count) => count !== 0))
    throw new Error("DEV_RUNTIME_BOOTSTRAP_QA_GRANTS_CONFLICT");
  const existingHeaders = (await manager.query(
    "SELECT entitlement_id FROM project_entitlement_headers WHERE entitlement_id=$1 OR principal_id=$2 FOR UPDATE",
    [entitlementId, input.principalId],
  )) as { entitlement_id: string }[];
  if (existingHeaders.length) throw new Error("DEV_RUNTIME_BOOTSTRAP_QA_GRANTS_CONFLICT");

  const now = new Date().toISOString();
  await manager.query(
    "INSERT INTO workspace_memberships(id,workspace_id,principal_id,state,valid_from,valid_until) VALUES($1,$2,$3,'ACTIVE',$4,$5)",
    [membershipId, input.workspaceId, input.principalId, now, input.validUntil],
  );
  await manager.query(
    "INSERT INTO role_assignments(id,workspace_id,project_id,principal_id,role_key,effect,permissions,valid_from,valid_until,project_access_scope,classification_ceiling_key) VALUES($1,$2,$3,$4,$5,'ALLOW',$6,$7,$8,'SELECTED_PROJECTS','INTERNAL')",
    [roleId, ...scope, grant.subject, JSON.stringify(permissions), now, input.validUntil],
  );
  const correlation = randomUUID();
  const actor = {
    kind: "SERVICE" as const,
    principalId: input.actorId,
    serviceKey: "dev-runtime-bootstrap",
  };
  await new ProjectEntitlementRepository(source).appendInTransaction(
    manager,
    createProjectEntitlementRevision({
      revisionId: randomUUID(),
      entitlementId,
      version: 1,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      principalId: input.principalId,
      operation: "GRANT",
      effect: "ALLOW",
      permissions,
      classificationCeilingKey: "INTERNAL",
      validFrom: now,
      validUntil: input.validUntil,
      actor,
      reason: grant.reason,
      correlationId: correlation,
      createdAt: now,
    }),
  );
  await manager.query(
    "INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes) VALUES($1,$2,$3,$4,$5,$8,'SUCCEEDED','DEV_BOOTSTRAP',$6,$6,NULL,'INTERNAL',$7)",
    [
      randomUUID(),
      input.workspaceId,
      input.projectId,
      now,
      actor,
      correlation,
      {
        demo: true,
        principalId: input.principalId,
        membershipId,
        roleId,
        entitlementId,
        permissions,
      },
      grant.action,
    ],
  );
}
