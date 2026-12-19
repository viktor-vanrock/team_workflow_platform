import type { EntityManager } from "typeorm";

import { RuntimeConfigurationRepository } from "@awp/platform-persistence-typeorm";

import { integrationConfigurationHash } from "../onboarding/configuration-hash.ts";
import { devQaProjectId, devQaWorkspaceId } from "../pilot/dev-qa-config.ts";
import {
  devMmPollingEnabled,
  devMmPollConnectionId,
  devMmPollProviderNamespace,
} from "./dev-mm-poll-policy.ts";

export async function resolveDevMmPollBinding(
  manager: EntityManager,
  env: Readonly<Record<string, string | undefined>>,
  externalUserId: string,
): Promise<string | null> {
  if (!devMmPollingEnabled(env) || !/^[a-z0-9]{26}$/u.test(externalUserId))
    throw new Error("DEV_MM_POLL_BINDING_DENIED");
  const scope = { workspaceId: devQaWorkspaceId, projectId: devQaProjectId };
  const heads = (await manager.query(
    "SELECT current_version,current_hash FROM runtime_configuration_headers WHERE workspace_id=$1 AND configuration_id='qa-mattermost-binding' AND kind='CONNECTOR_BINDING' AND state='PUBLISHED' FOR SHARE",
    [scope.workspaceId],
  )) as { current_version: number; current_hash: `sha256:${string}` }[];
  if (heads.length !== 1) throw new Error("DEV_MM_POLL_BINDING_DENIED");
  const binding = await new RuntimeConfigurationRepository().current(
    manager,
    scope,
    {
      id: "qa-mattermost-binding",
      version: heads[0]!.current_version,
      contentHash: heads[0]!.current_hash,
    },
    "CONNECTOR_BINDING",
  );
  const projects = binding.document.projects;
  if (
    binding.projectIds.length !== 1 ||
    binding.projectIds[0] !== scope.projectId ||
    binding.document.provider !== "mattermost" ||
    !Array.isArray(projects) ||
    projects.length !== 1 ||
    !projects[0] ||
    typeof projects[0] !== "object" ||
    Array.isArray(projects[0])
  )
    throw new Error("DEV_MM_POLL_BINDING_DENIED");
  const project = projects[0] as Record<string, unknown>;
  const ref = project.connectionRef as Record<string, unknown> | undefined;
  if (
    project.projectId !== scope.projectId ||
    project.connectorKey !== "mattermost.hermes-intake" ||
    !ref ||
    ref.id !== devMmPollConnectionId ||
    typeof ref.version !== "number" ||
    typeof ref.contentHash !== "string"
  )
    throw new Error("DEV_MM_POLL_BINDING_DENIED");
  const connections = (await manager.query(
    "SELECT r.content,r.content_hash,r.version FROM connection_headers h JOIN connection_revisions r ON (r.workspace_id,r.header_id,r.version)=(h.workspace_id,h.id,h.current_published_version) WHERE h.workspace_id=$1 AND h.id=$2 AND r.status='PUBLISHED' AND r.content->'connectorRef'->>'key'='mattermost.hermes-intake' FOR SHARE OF h",
    [scope.workspaceId, ref.id],
  )) as { content: Record<string, unknown>; content_hash: string; version: number }[];
  if (
    connections.length !== 1 ||
    connections[0]!.version !== ref.version ||
    connections[0]!.content_hash !== ref.contentHash ||
    integrationConfigurationHash("connection", connections[0]!.content) !==
      connections[0]!.content_hash
  )
    throw new Error("DEV_MM_POLL_BINDING_DENIED");
  const mappings = (await manager.query(
    "SELECT principal_id FROM external_principal_bindings WHERE workspace_id=$1 AND connection_header_id=$2 AND provider_namespace=$3 AND external_principal_kind='EXTERNAL_HUMAN' AND external_principal_id=$4 AND state='VERIFIED' AND verified_at IS NOT NULL AND verification_evidence_hash ~ '^sha256:[0-9a-f]{64}$' AND revoked_at IS NULL FOR SHARE",
    [scope.workspaceId, ref.id, devMmPollProviderNamespace, externalUserId],
  )) as { principal_id: string }[];
  if (mappings.length > 1) throw new Error("DEV_MM_POLL_BINDING_DENIED");
  return mappings[0]?.principal_id ?? null;
}
