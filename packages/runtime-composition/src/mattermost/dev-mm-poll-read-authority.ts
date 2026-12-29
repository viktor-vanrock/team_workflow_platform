import { randomUUID } from "node:crypto";

import type { EntityManager } from "typeorm";

import {
  type AuthorizationBasisRef,
  defaultClassificationCatalog,
  DenyByDefaultAuthorizationPolicy,
} from "@awp/platform-core";
import { TypeOrmScopedAccessRepository } from "@awp/platform-persistence-typeorm";

import { devQaProjectId, devQaWorkspaceId } from "../pilot/dev-qa-config.ts";
import { resolveDevMmPollBinding } from "./dev-mm-poll-binding.ts";

export type DevMmPollReadAuthority =
  | { readonly state: "UNBOUND" }
  | { readonly state: "DENIED" }
  | { readonly state: "ALLOWED"; readonly principalId: string };

export async function currentDevMmPollReadAuthority(
  manager: EntityManager,
  env: Readonly<Record<string, string | undefined>>,
  externalUserId: string,
  resourceClassifications: readonly string[] = [],
): Promise<DevMmPollReadAuthority> {
  const result = await currentDevMmPollAuthority(
    manager,
    env,
    externalUserId,
    resourceClassifications,
    "READ",
  );
  return result.state === "AUTHORIZED"
    ? { state: "ALLOWED", principalId: result.principalId }
    : result;
}

export async function currentDevMmPollCreateAuthority(
  manager: EntityManager,
  env: Readonly<Record<string, string | undefined>>,
  externalUserId: string,
  resourceClassifications: readonly string[] = [],
): Promise<DevMmPollReadAuthority> {
  const result = await currentDevMmPollAuthority(
    manager,
    env,
    externalUserId,
    resourceClassifications,
    "CREATE",
  );
  return result.state === "AUTHORIZED"
    ? { state: "ALLOWED", principalId: result.principalId }
    : result;
}

export async function currentDevMmPollAssignAuthority(
  manager: EntityManager,
  env: Readonly<Record<string, string | undefined>>,
  externalUserId: string,
  resourceClassifications: readonly string[] = [],
): Promise<DevMmPollReadAuthority> {
  const result = await currentDevMmPollAuthority(
    manager,
    env,
    externalUserId,
    resourceClassifications,
    "ASSIGN",
  );
  return result.state === "AUTHORIZED"
    ? { state: "ALLOWED", principalId: result.principalId }
    : result;
}

export async function currentDevMmPollCreateCommandAuthority(
  manager: EntityManager,
  env: Readonly<Record<string, string | undefined>>,
  externalUserId: string,
): Promise<
  | DevMmPollReadAuthority
  | {
      readonly state: "AUTHORIZED";
      readonly principalId: string;
      readonly actor: {
        readonly kind: "HUMAN";
        readonly principalId: string;
        readonly issuer: string;
        readonly subject: string;
      };
      readonly basis: AuthorizationBasisRef;
      readonly classification: string;
    }
> {
  return await currentDevMmPollAuthority(
    manager,
    env,
    externalUserId,
    ["INTERNAL"],
    "CREATE",
    true,
  );
}

export async function currentDevMmPollAssignCommandAuthority(
  manager: EntityManager,
  env: Readonly<Record<string, string | undefined>>,
  externalUserId: string,
) {
  return await currentDevMmPollAuthority(manager, env, externalUserId, ["INTERNAL"], "ASSIGN", true);
}

async function currentDevMmPollAuthority(
  manager: EntityManager,
  env: Readonly<Record<string, string | undefined>>,
  externalUserId: string,
  resourceClassifications: readonly string[],
  action: "READ" | "CREATE" | "ASSIGN",
  includeCommandContext = false,
): Promise<
  | DevMmPollReadAuthority
  | {
      readonly state: "AUTHORIZED";
      readonly principalId: string;
      readonly actor: {
        readonly kind: "HUMAN";
        readonly principalId: string;
        readonly issuer: string;
        readonly subject: string;
      };
      readonly basis: AuthorizationBasisRef;
      readonly classification: string;
    }
> {
  const principalId = await resolveDevMmPollBinding(manager, env, externalUserId);
  if (!principalId) return { state: "UNBOUND" };
  const scope = {
    kind: "PROJECT" as const,
    workspaceId: devQaWorkspaceId,
    projectId: devQaProjectId,
  };
  const workspace = (await manager.query(
    "SELECT id FROM workspaces WHERE id=$1 AND state='ACTIVE' FOR SHARE",
    [scope.workspaceId],
  )) as unknown[];
  const projects = (await manager.query(
    "SELECT id FROM projects WHERE workspace_id=$1 AND id=$2 AND state='ACTIVE' AND registration_status='ACTIVE' FOR SHARE",
    [scope.workspaceId, scope.projectId],
  )) as unknown[];
  const identities = (await manager.query(
    "SELECT issuer,subject FROM identities WHERE id=$1 AND kind='HUMAN' FOR SHARE",
    [principalId],
  )) as { issuer: string; subject: string }[];
  if (workspace.length !== 1 || projects.length !== 1 || identities.length !== 1)
    return { state: "DENIED" };
  await manager.query(
    "SELECT id FROM workspace_memberships WHERE workspace_id=$1 AND principal_id=$2 ORDER BY id FOR SHARE",
    [scope.workspaceId, principalId],
  );
  await manager.query(
    "SELECT id FROM role_assignments WHERE workspace_id=$1 AND principal_id=$2 AND (project_id IS NULL OR project_id=$3) ORDER BY id FOR SHARE",
    [scope.workspaceId, principalId, scope.projectId],
  );
  await manager.query(
    "SELECT id FROM project_entitlements WHERE workspace_id=$1 AND principal_id=$2 AND project_id=$3 ORDER BY id FOR SHARE",
    [scope.workspaceId, principalId, scope.projectId],
  );
  const access = new TypeOrmScopedAccessRepository(manager);
  const project = await access.getProject(scope);
  if (
    !project ||
    project.state !== "ACTIVE" ||
    !["PUBLIC", "INTERNAL"].includes(project.classification.key)
  )
    return { state: "DENIED" };
  if (
    resourceClassifications.some(
      (classification) => !["PUBLIC", "INTERNAL"].includes(classification),
    )
  )
    return { state: "DENIED" };
  const at = new Date();
  const facts = await access.authorizationFacts(scope, principalId, at);
  const actor = {
    kind: "HUMAN" as const,
    principalId,
    issuer: identities[0]!.issuer,
    subject: identities[0]!.subject,
  };
  const correlationId = randomUUID();
  const policy = new DenyByDefaultAuthorizationPolicy();
  let basis: AuthorizationBasisRef | undefined;
  const permissions =
    action === "READ"
      ? ["work-item.read"]
      : action === "CREATE"
        ? ["work-item.create"]
        : ["work-item.read", "command.execute", "integration.use"];
  for (const classification of [
    project.classification,
    ...resourceClassifications.map((key) => defaultClassificationCatalog.reference(key)),
  ]) {
    for (const permission of permissions) {
      const decision = policy.decide({
        context: { actor, scope, correlationId, causationId: correlationId },
        permission,
        resourceClassification: classification,
        facts,
        at,
        operationClass: action === "READ" ? "READ" : "EFFECT",
      });
      if (!decision.allowed) return { state: "DENIED" };
      if (!basis) basis = decision.basis;
    }
  }
  if (includeCommandContext) {
    if (!basis || basis.kind !== "PROJECT") return { state: "DENIED" };
    return {
      state: "AUTHORIZED",
      principalId,
      actor,
      basis,
      classification: project.classification.key,
    };
  }
  return { state: "ALLOWED", principalId };
}
