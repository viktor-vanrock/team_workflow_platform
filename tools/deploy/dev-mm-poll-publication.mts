import { randomUUID } from "node:crypto";

import type { DataSource } from "typeorm";

import { pilotContentHash } from "../../packages/platform-core/src/index.ts";
import { RuntimeConfigurationRepository } from "../../packages/platform-persistence-typeorm/src/index.ts";
import { devMmHermesChatNetworkPolicy, devMmHermesNetworkPolicy } from "../../packages/runtime-composition/src/mattermost/dev-mm-hermes-policy.ts";
import {
  devMmClarificationNetworkPolicy,
  devMmPollingEnabled,
  devMmPollNetworkPolicy,
  devMmPollOperatorPrincipalId,
  devMmPollOperatorUserId,
  devMmPollProviderNamespace,
} from "../../packages/runtime-composition/src/mattermost/dev-mm-poll-policy.ts";
import { integrationConfigurationHash } from "../../packages/runtime-composition/src/onboarding/configuration-hash.ts";
import { devBootstrapProjectId, devBootstrapWorkspaceId } from "./dev-bootstrap-policies.mts";
import { readDevBootstrapWorkspace } from "./dev-bootstrap-workspace.mts";
import { devMattermostConnectionId } from "./dev-mattermost-configuration.mts";

const scope = { workspaceId: devBootstrapWorkspaceId, projectId: devBootstrapProjectId };

export async function publishDevMmPoll(source: DataSource, env: NodeJS.ProcessEnv) {
  if (!devMmPollingEnabled(env)) throw new Error("DEV_MM_POLL_PUBLICATION_DENIED");
  const validUntil = readDevBootstrapWorkspace(env).network.validUntil;
  if (typeof validUntil !== "string" || Date.parse(validUntil) <= Date.now())
    throw new Error("DEV_MM_POLL_PUBLICATION_DENIED");
  const { document, ref } = devMmPollNetworkPolicy(validUntil);
  return await source.transaction("SERIALIZABLE", async (manager) => {
    await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `dev-mm-poll:${scope.workspaceId}`,
    ]);
    const identities = (await manager.query(
      "SELECT id,kind FROM identities WHERE issuer='urn:awp:bootstrap' AND subject='dev-runtime-configuration' FOR SHARE",
    )) as { id: string; kind: string }[];
    if (identities.length !== 1 || identities[0]!.kind !== "SERVICE")
      throw new Error("DEV_MM_POLL_PUBLICATION_DENIED");
    const actor = identities[0]!.id;
    const operators = (await manager.query(
      "SELECT id FROM identities WHERE id=$1 AND kind='HUMAN' FOR SHARE",
      [devMmPollOperatorPrincipalId],
    )) as unknown[];
    if (operators.length !== 1) throw new Error("DEV_MM_POLL_OPERATOR_REQUIRED");
    const connections = (await manager.query(
      `SELECT r.content,r.content_hash,r.version FROM connection_headers h JOIN connection_revisions r ON (r.workspace_id,r.header_id,r.version)=(h.workspace_id,h.id,h.current_published_version) WHERE h.workspace_id=$1 AND h.id=$2 AND r.status='PUBLISHED' AND r.content->'connectorRef'->>'key'='mattermost.hermes-intake' FOR SHARE OF h`,
      [scope.workspaceId, devMattermostConnectionId],
    )) as { content: Record<string, unknown>; content_hash: string; version: number }[];
    if (
      connections.length !== 1 ||
      integrationConfigurationHash("connection", connections[0]!.content) !==
        connections[0]!.content_hash
    )
      throw new Error("DEV_MM_POLL_CONNECTION_REQUIRED");
    const bindingHeads = (await manager.query(
      "SELECT current_version,current_hash FROM runtime_configuration_headers WHERE workspace_id=$1 AND configuration_id='qa-mattermost-binding' AND kind='CONNECTOR_BINDING' AND state='PUBLISHED' FOR SHARE",
      [scope.workspaceId],
    )) as { current_version: number; current_hash: `sha256:${string}` }[];
    if (bindingHeads.length !== 1) throw new Error("DEV_MM_POLL_CONNECTION_REQUIRED");
    const repository = new RuntimeConfigurationRepository();
    for (const hermes of [
      devMmClarificationNetworkPolicy(validUntil),
      ...(env.AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED === "true" ? [devMmHermesNetworkPolicy(validUntil)] : []),
      ...(env.AWP_DEV_HERMES_MM_CHAT_ENABLED === "true" ? [devMmHermesChatNetworkPolicy(validUntil)] : []),
    ]) {
      const existing = (await manager.query(
        "SELECT current_version,current_hash,state,kind FROM runtime_configuration_headers WHERE workspace_id=$1 AND configuration_id=$2 FOR UPDATE",
        [scope.workspaceId, hermes.ref.id],
      )) as { current_version: number; current_hash: string; state: string; kind: string }[];
      if (existing.length) {
        if (existing.length !== 1 || existing[0]!.current_version !== hermes.ref.version ||
            existing[0]!.current_hash !== hermes.ref.contentHash || existing[0]!.state !== "PUBLISHED" ||
            existing[0]!.kind !== "NETWORK_POLICY") throw new Error("DEV_MM_HERMES_POLICY_CONFLICT");
        const current = await repository.current(manager, scope, hermes.ref, "NETWORK_POLICY");
        if (current.publishedBy !== actor || current.validUntil !== validUntil ||
            current.projectIds.length !== 1 || current.projectIds[0] !== scope.projectId)
          throw new Error("DEV_MM_HERMES_POLICY_CONFLICT");
      } else {
        const correlation = randomUUID();
        await repository.publish(manager, {
          schemaVersion: 1, workspaceId: scope.workspaceId, projectIds: [scope.projectId],
          kind: "NETWORK_POLICY", ref: hermes.ref, document: hermes.document,
          publishedBy: actor, publishedAt: new Date().toISOString(), validUntil, correlationId: correlation,
        }, 0);
        await manager.query(
          "INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes) VALUES($1,$2,$3,clock_timestamp(),$4,'runtime-config.bootstrap','SUCCEEDED','DEV_BOOTSTRAP',$1,$1,NULL,'INTERNAL',$5)",
          [correlation, scope.workspaceId, scope.projectId,
            { kind: "SERVICE", principalId: actor, serviceKey: "dev-runtime-bootstrap" },
            { kind: "NETWORK_POLICY", ref: hermes.ref }],
        );
      }
    }
    const binding = await repository.current(
      manager,
      scope,
      {
        id: "qa-mattermost-binding",
        version: bindingHeads[0]!.current_version,
        contentHash: bindingHeads[0]!.current_hash,
      },
      "CONNECTOR_BINDING",
    );
    const projects = binding.document.projects;
    if (
      binding.projectIds.length !== 1 ||
      binding.projectIds[0] !== scope.projectId ||
      binding.publishedBy !== actor ||
      binding.document.provider !== "mattermost" ||
      !Array.isArray(projects) ||
      projects.length !== 1 ||
      !projects[0] ||
      typeof projects[0] !== "object" ||
      Array.isArray(projects[0])
    )
      throw new Error("DEV_MM_POLL_CONNECTION_REQUIRED");
    const project = projects[0] as Record<string, unknown>;
    const connectionRef = project.connectionRef as Record<string, unknown> | undefined;
    if (
      project.projectId !== scope.projectId ||
      project.connectorKey !== "mattermost.hermes-intake" ||
      connectionRef?.id !== devMattermostConnectionId ||
      connectionRef?.version !== connections[0]!.version ||
      connectionRef?.contentHash !== connections[0]!.content_hash
    )
      throw new Error("DEV_MM_POLL_CONNECTION_REQUIRED");
    const heads = (await manager.query(
      "SELECT current_version,current_hash,state,kind FROM runtime_configuration_headers WHERE workspace_id=$1 AND configuration_id=$2 FOR UPDATE",
      [scope.workspaceId, ref.id],
    )) as { current_version: number; current_hash: string; state: string; kind: string }[];
    if (heads.length) {
      if (
        heads.length !== 1 ||
        heads[0]!.current_version !== ref.version ||
        heads[0]!.current_hash !== ref.contentHash ||
        heads[0]!.state !== "PUBLISHED" ||
        heads[0]!.kind !== "NETWORK_POLICY"
      )
        throw new Error("DEV_MM_POLL_PUBLICATION_CONFLICT");
      const current = await repository.current(manager, scope, ref, "NETWORK_POLICY");
      if (
        current.publishedBy !== actor ||
        current.validUntil !== validUntil ||
        current.projectIds.length !== 1 ||
        current.projectIds[0] !== scope.projectId ||
        pilotContentHash(current.document) !== ref.contentHash
      )
        throw new Error("DEV_MM_POLL_PUBLICATION_CONFLICT");
    } else {
      const correlation = randomUUID();
      await repository.publish(
        manager,
        {
          schemaVersion: 1,
          workspaceId: scope.workspaceId,
          projectIds: [scope.projectId],
          kind: "NETWORK_POLICY",
          ref,
          document,
          publishedBy: actor,
          publishedAt: new Date().toISOString(),
          validUntil,
          correlationId: correlation,
        },
        0,
      );
      await manager.query(
        "INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes) VALUES($1,$2,$3,clock_timestamp(),$4,'runtime-config.bootstrap','SUCCEEDED','DEV_BOOTSTRAP',$1,$1,NULL,'INTERNAL',$5)",
        [
          correlation,
          scope.workspaceId,
          scope.projectId,
          { kind: "SERVICE", principalId: actor, serviceKey: "dev-runtime-bootstrap" },
          { kind: "NETWORK_POLICY", ref },
        ],
      );
    }
    const existing = (await manager.query(
      "SELECT id,principal_id,state,verification_method,verification_evidence_hash,verified_by,verified_at,revoked_at FROM external_principal_bindings WHERE workspace_id=$1 AND connection_header_id=$2 AND provider_namespace=$3 AND external_principal_kind='EXTERNAL_HUMAN' AND (external_principal_id=$4 OR principal_id=$5) FOR UPDATE",
      [
        scope.workspaceId,
        devMattermostConnectionId,
        devMmPollProviderNamespace,
        devMmPollOperatorUserId,
        devMmPollOperatorPrincipalId,
      ],
    )) as {
      id: string;
      principal_id: string;
      state: string;
      verification_method: string;
      verification_evidence_hash: string;
      verified_by: string;
      verified_at: Date | null;
      revoked_at: Date | null;
    }[];
    const evidence = pilotContentHash({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      connectionId: devMattermostConnectionId,
      namespace: devMmPollProviderNamespace,
      externalUserId: devMmPollOperatorUserId,
      principalId: devMmPollOperatorPrincipalId,
    });
    if (existing.length) {
      if (
        existing.length !== 1 ||
        existing[0]!.principal_id !== devMmPollOperatorPrincipalId ||
        existing[0]!.state !== "VERIFIED" ||
        existing[0]!.verification_method !== "DEV_SERVICE_BOOTSTRAP" ||
        existing[0]!.verification_evidence_hash !== evidence ||
        existing[0]!.verified_by !== actor ||
        !existing[0]!.verified_at ||
        existing[0]!.revoked_at
      )
        throw new Error("DEV_MM_POLL_BINDING_CONFLICT");
      const matches = (await manager.query(
        "SELECT 1 FROM external_principal_bindings WHERE id=$1 AND external_principal_id=$2",
        [existing[0]!.id, devMmPollOperatorUserId],
      )) as unknown[];
      if (matches.length !== 1) throw new Error("DEV_MM_POLL_BINDING_CONFLICT");
      const audits = (await manager.query(
        "SELECT actor,attributes FROM audit_events WHERE workspace_id=$1 AND project_id=$2 AND action='mattermost-poll-binding.bootstrap'",
        [scope.workspaceId, scope.projectId],
      )) as {
        actor: { kind?: string; principalId?: string };
        attributes: { bindingId?: string; evidence?: string };
      }[];
      if (
        audits.length !== 1 ||
        audits[0]!.actor.kind !== "SERVICE" ||
        audits[0]!.actor.principalId !== actor ||
        audits[0]!.attributes.bindingId !== existing[0]!.id ||
        audits[0]!.attributes.evidence !== evidence
      )
        throw new Error("DEV_MM_POLL_BINDING_CONFLICT");
    } else {
      const id = randomUUID();
      await manager.query(
        "INSERT INTO external_principal_bindings(id,workspace_id,connection_header_id,provider_namespace,external_principal_kind,external_principal_id,principal_id,state,verification_method,verification_evidence_hash,verified_by,verified_at,created_at,updated_at) VALUES($1,$2,$3,$4,'EXTERNAL_HUMAN',$5,$6,'VERIFIED','DEV_SERVICE_BOOTSTRAP',$7,$8,clock_timestamp(),clock_timestamp(),clock_timestamp())",
        [
          id,
          scope.workspaceId,
          devMattermostConnectionId,
          devMmPollProviderNamespace,
          devMmPollOperatorUserId,
          devMmPollOperatorPrincipalId,
          evidence,
          actor,
        ],
      );
      await manager.query(
        "INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes) VALUES($1,$2,$3,clock_timestamp(),$4,'mattermost-poll-binding.bootstrap','SUCCEEDED','DEV_BOOTSTRAP',$1,$1,NULL,'INTERNAL',$5)",
        [
          randomUUID(),
          scope.workspaceId,
          scope.projectId,
          { kind: "SERVICE", principalId: actor, serviceKey: "dev-runtime-bootstrap" },
          { bindingId: id, evidence },
        ],
      );
    }
    return ref;
  });
}
