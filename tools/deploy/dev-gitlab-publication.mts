import { randomUUID } from "node:crypto";

import type { DataSource } from "typeorm";

import { pilotContentHash } from "../../packages/platform-core/src/index.ts";
import { RuntimeConfigurationRepository } from "../../packages/platform-persistence-typeorm/src/index.ts";
import { integrationConfigurationHash } from "../../packages/runtime-composition/src/onboarding/configuration-hash.ts";
import { devBootstrapProjectId, devBootstrapWorkspaceId } from "./dev-bootstrap-policies.mts";
import { devGitLabBindingId, generateDevGitLabConfiguration } from "./dev-gitlab-configuration.mts";
import { generateDevGitLabNetworkPolicy } from "./dev-gitlab-network-bootstrap.mts";

export async function publishDevGitLabConfiguration(source: DataSource, env: NodeJS.ProcessEnv, mattermost: boolean) {
  const scope = { workspaceId: devBootstrapWorkspaceId, projectId: devBootstrapProjectId };
  const generated = generateDevGitLabConfiguration({ env, ...scope });
  const network = generateDevGitLabNetworkPolicy(env, mattermost);
  const capability = generated.profile.capabilityConfigurations[0]!;
  const binding = {
    key: "dev-gitlab-read-project-binding",
    dataClassificationKey: "INTERNAL",
    entries: [{
      logicalRole: "SOURCE_CONTEXT",
      capabilityKey: "source-context.read",
      exactContractVersion: "1.0.0",
      environmentScope: "NON_PROD",
      classificationCeilingKey: "INTERNAL",
      profileRef: generated.profileRef,
      externalScope: capability.externalScope,
    }],
  };
  const integrationBindingRef = {
    id: devGitLabBindingId,
    version: 1,
    contentHash: integrationConfigurationHash("project_integration_binding", {
      ...binding, revisionId: "deterministic",
    }) as `sha256:${string}`,
  };
  const document = {
    provider: "gitlab",
    projects: [{ projectId: scope.projectId, connectorKey: generated.profile.connectorRef.key,
      endpoint: generated.connection.endpoint, integrationBindingRef,
      profileRef: generated.profileRef, connectionRef: generated.connectionRef }],
  };
  const ref = { id: "qa-gitlab-read-binding", version: 1,
    contentHash: pilotContentHash(document) as `sha256:${string}` };
  return await source.transaction("SERIALIZABLE", async (manager) => {
    await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `dev-gitlab-configuration:${scope.workspaceId}:${scope.projectId}`,
    ]);
    const identities = (await manager.query(
      "SELECT id,kind FROM identities WHERE issuer='urn:awp:bootstrap' AND subject='dev-runtime-configuration' FOR SHARE",
    )) as { id: string; kind: string }[];
    if (identities.length !== 1 || identities[0]!.kind !== "SERVICE")
      throw new Error("DEV_GITLAB_PUBLICATION_IDENTITY_REQUIRED");
    const actor = identities[0]!.id;
    const projects = (await manager.query(
      "SELECT p.id FROM projects p JOIN workspaces w ON w.id=p.workspace_id WHERE p.workspace_id=$1 AND p.id=$2 AND p.state='ACTIVE' AND w.state='ACTIVE' FOR SHARE OF p,w",
      [scope.workspaceId, scope.projectId],
    )) as unknown[];
    if (projects.length !== 1) throw new Error("DEV_GITLAB_PUBLICATION_PROJECT_REQUIRED");
    const basis = { kind: "WORKSPACE", policyVersion: "DEV_BOOTSTRAP",
      membershipRef: { id: actor, version: 1 }, roleAssignmentRefs: [], entitlementRefs: [], skillContext: "NOT_APPLICABLE" };
    const descriptors = [
      { table: "connection", kind: "CONNECTION", content: generated.connection, ref: generated.connectionRef },
      { table: "connector_profile", kind: "PROFILE", content: generated.profile, ref: generated.profileRef },
      { table: "project_integration_binding", kind: "BINDING", content: binding, ref: integrationBindingRef },
    ] as const;
    for (const descriptor of descriptors) {
      const isBinding = descriptor.table === "project_integration_binding";
      const rows = (await manager.query(
        `SELECT h.id,h.key,h.current_published_version,r.id AS revision_id,r.status,r.content,r.content_hash FROM ${descriptor.table}_headers h LEFT JOIN ${descriptor.table}_revisions r ON r.workspace_id=h.workspace_id AND r.header_id=h.id AND r.version=1${isBinding ? " AND r.project_id=h.project_id" : ""} WHERE h.workspace_id=$1 AND (h.id=$2 OR (h.key=$3${isBinding ? " AND h.project_id=$4" : ""})) FOR UPDATE OF h`,
        [scope.workspaceId, descriptor.ref.id, descriptor.content.key, ...(isBinding ? [scope.projectId] : [])],
      )) as { id: string; key: string; current_published_version: number; revision_id: string;
        status: string; content: Record<string, unknown>; content_hash: string }[];
      const expectedBasis = { ...basis, kind: isBinding ? "PROJECT" : "WORKSPACE" };
      if (rows.length) {
        const row = rows[0]!;
        if (rows.length !== 1 || row.id !== descriptor.ref.id || row.key !== descriptor.content.key ||
          row.current_published_version !== 1 || row.status !== "PUBLISHED" ||
          row.content_hash !== descriptor.ref.contentHash || row.content.id !== row.id ||
          row.content.revisionId !== row.revision_id || row.content.workspaceId !== scope.workspaceId ||
          (isBinding && row.content.projectId !== scope.projectId) || row.content.version !== 1 ||
          row.content.createdBy !== actor || pilotContentHash(row.content.authorizationBasis) !== pilotContentHash(expectedBasis) ||
          integrationConfigurationHash(descriptor.table, row.content) !== descriptor.ref.contentHash)
          throw new Error("DEV_GITLAB_PUBLICATION_CONFLICT");
        const reports = (await manager.query(
          "SELECT 1 FROM integration_validation_reports WHERE workspace_id=$1 AND project_id IS NOT DISTINCT FROM $2::uuid AND subject_kind=$3 AND subject_id=$4 AND subject_version=1 AND outcome='VALID' AND content_hash=$5",
          [scope.workspaceId, isBinding ? scope.projectId : null, descriptor.kind, descriptor.ref.id, descriptor.ref.contentHash],
        )) as unknown[];
        const audits = (await manager.query(
          "SELECT actor,attributes FROM audit_events WHERE workspace_id=$1 AND project_id=$2 AND action='gitlab-read-configuration.bootstrap' AND attributes->>'id'=$3",
          [scope.workspaceId, scope.projectId, descriptor.ref.id],
        )) as { actor: { kind?: string; principalId?: string }; attributes: { kind?: string; contentHash?: string; version?: number } }[];
        if (reports.length !== 1 || audits.length !== 1 || audits[0]!.actor.kind !== "SERVICE" ||
          audits[0]!.actor.principalId !== actor || audits[0]!.attributes.kind !== descriptor.kind ||
          audits[0]!.attributes.contentHash !== descriptor.ref.contentHash || audits[0]!.attributes.version !== 1)
          throw new Error("DEV_GITLAB_PUBLICATION_CONFLICT");
      } else {
        const revisionId = randomUUID();
        const content = { ...descriptor.content, id: descriptor.ref.id, revisionId,
          workspaceId: scope.workspaceId, ...(isBinding ? { projectId: scope.projectId } : {}),
          version: 1, createdAt: new Date().toISOString(), createdBy: actor, authorizationBasis: expectedBasis };
        if (isBinding) {
          await manager.query("INSERT INTO project_integration_binding_headers(id,workspace_id,project_id,key,current_published_version,row_version) VALUES($1,$2,$3,$4,1,1)",
            [descriptor.ref.id, scope.workspaceId, scope.projectId, descriptor.content.key]);
          await manager.query("INSERT INTO project_integration_binding_revisions(id,workspace_id,project_id,header_id,version,status,content,content_hash,created_at) VALUES($1,$2,$3,$4,1,'PUBLISHED',$5,$6,clock_timestamp())",
            [revisionId, scope.workspaceId, scope.projectId, descriptor.ref.id, JSON.stringify(content), descriptor.ref.contentHash]);
        } else {
          await manager.query(`INSERT INTO ${descriptor.table}_headers(id,workspace_id,key,current_published_version,row_version) VALUES($1,$2,$3,1,1)`,
            [descriptor.ref.id, scope.workspaceId, descriptor.content.key]);
          await manager.query(`INSERT INTO ${descriptor.table}_revisions(id,workspace_id,header_id,version,status,content,content_hash,created_at) VALUES($1,$2,$3,1,'PUBLISHED',$4,$5,clock_timestamp())`,
            [revisionId, scope.workspaceId, descriptor.ref.id, JSON.stringify(content), descriptor.ref.contentHash]);
        }
        await manager.query("INSERT INTO integration_validation_reports(id,workspace_id,project_id,subject_kind,subject_id,subject_version,outcome,content_hash,report,created_at) VALUES($1,$2,$3,$4,$5,1,'VALID',$6,$7,clock_timestamp())",
          [randomUUID(), scope.workspaceId, isBinding ? scope.projectId : null, descriptor.kind, descriptor.ref.id,
            descriptor.ref.contentHash, JSON.stringify({ checks: [{ key: "dev-gitlab-read-fixed-scope", outcome: "PASS" }], actor: { kind: "SERVICE", principalId: actor }, demo: true })]);
        const correlation = randomUUID();
        await manager.query("INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes) VALUES($1,$2,$3,clock_timestamp(),$4,'gitlab-read-configuration.bootstrap','SUCCEEDED','DEV_BOOTSTRAP',$5,$5,NULL,'INTERNAL',$6)",
          [randomUUID(), scope.workspaceId, scope.projectId, { kind: "SERVICE", principalId: actor, serviceKey: "dev-runtime-bootstrap" }, correlation,
            { kind: descriptor.kind, id: descriptor.ref.id, version: 1, contentHash: descriptor.ref.contentHash }]);
      }
    }
    const repository = new RuntimeConfigurationRepository();
    const heads = (await manager.query("SELECT current_version,current_hash,state,kind FROM runtime_configuration_headers WHERE workspace_id=$1 AND configuration_id=$2 FOR UPDATE", [scope.workspaceId, ref.id])) as { current_version: number; current_hash: string; state: string; kind: string }[];
    if (heads.length) {
      if (heads.length !== 1 || heads[0]!.current_version !== 1 || heads[0]!.current_hash !== ref.contentHash || heads[0]!.state !== "PUBLISHED" || heads[0]!.kind !== "CONNECTOR_BINDING")
        throw new Error("DEV_GITLAB_PUBLICATION_CONFLICT");
      const current = await repository.current(manager, scope, ref, "CONNECTOR_BINDING");
      if (current.publishedBy !== actor || current.validUntil !== network.validUntil || current.projectIds.length !== 1 || current.projectIds[0] !== scope.projectId || pilotContentHash(current.document) !== ref.contentHash)
        throw new Error("DEV_GITLAB_PUBLICATION_CONFLICT");
      const audits = (await manager.query(
        "SELECT actor,attributes FROM audit_events WHERE workspace_id=$1 AND project_id=$2 AND action='gitlab-read-runtime-binding.bootstrap'",
        [scope.workspaceId, scope.projectId],
      )) as { actor: { kind?: string; principalId?: string }; attributes: { ref?: unknown } }[];
      if (audits.length !== 1 || audits[0]!.actor.kind !== "SERVICE" ||
        audits[0]!.actor.principalId !== actor || pilotContentHash(audits[0]!.attributes.ref) !== pilotContentHash(ref))
        throw new Error("DEV_GITLAB_PUBLICATION_CONFLICT");
    } else {
      const correlation = randomUUID();
      await repository.publish(manager, { schemaVersion: 1, workspaceId: scope.workspaceId, projectIds: [scope.projectId], kind: "CONNECTOR_BINDING", ref, document, publishedBy: actor, publishedAt: new Date().toISOString(), validUntil: network.validUntil, correlationId: correlation }, 0);
      await manager.query("INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes) VALUES($1,$2,$3,clock_timestamp(),$4,'gitlab-read-runtime-binding.bootstrap','SUCCEEDED','DEV_BOOTSTRAP',$5,$5,NULL,'INTERNAL',$6)",
        [randomUUID(), scope.workspaceId, scope.projectId, { kind: "SERVICE", principalId: actor, serviceKey: "dev-runtime-bootstrap" }, correlation, { ref }]);
    }
    return { ref, document, integrationBindingRef, connection: generated.connectionRef, profile: generated.profileRef, validUntil: network.validUntil };
  });
}
