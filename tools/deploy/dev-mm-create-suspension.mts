import { randomUUID } from "node:crypto";

import type { EntityManager } from "typeorm";

import { assertExactRevisionRef, type ExactRevisionRef, samePilotRef } from "../../packages/platform-core/src/index.ts";
import { RuntimeConfigurationRepository } from "../../packages/platform-persistence-typeorm/src/index.ts";
import { devMattermostEnabled } from "../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import { integrationConfigurationHash } from "../../packages/runtime-composition/src/onboarding/configuration-hash.ts";
import { type DeploymentPolicy, devMmCreateBindingsAllowed } from "../../packages/runtime-composition/src/pilot/deployment-config.ts";
import { devBootstrapProjectId, devBootstrapWorkspaceId } from "./dev-bootstrap-policies.mts";
import { devJiraConfigurationIds, devMmJiraCreateConfigurationIds } from "./dev-jira-configuration.mts";

export async function suspendDevMmCreateBinding(input: {
  manager: EntityManager;
  deployment: DeploymentPolicy;
  env: NodeJS.ProcessEnv;
  actorId: string;
}) {
  const { manager, env, actorId } = input;
  let deployment = input.deployment;
  const invalid = () => new Error("DEV_MM_CREATE_SUSPENSION_CONFLICT");
  if (!manager.queryRunner?.isTransactionActive || env.AWP_DEV_MM_JIRA_CREATE_ENABLED === "true" ||
    env.AWP_QA_WITHOUT_PROVIDERS_DEV !== "true" || deployment.workspaceId !== devBootstrapWorkspaceId ||
    deployment.projectIds.length !== 1 || deployment.projectIds[0] !== devBootstrapProjectId ||
    !devMattermostEnabled(env, { workspaceId: deployment.workspaceId, projectId: devBootstrapProjectId })) throw invalid();
  await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
    `dev-jira-binding:${devBootstrapWorkspaceId}:${devBootstrapProjectId}`,
  ]);
  if (!devMmCreateBindingsAllowed(deployment, { ...env, AWP_DEV_MM_JIRA_CREATE_ENABLED: "true" })) {
    const jira = deployment.connectorBindings.filter((entry) => entry.provider === "jira");
    if (jira.length !== 1 || jira[0]!.ref.id !== "qa-jira-binding" || jira[0]!.ref.version !== 1) throw invalid();
    const bindings = await manager.query(`SELECT current_published_version FROM project_integration_binding_headers
      WHERE workspace_id=$1 AND project_id=$2 AND id=$3 FOR UPDATE`,
    [devBootstrapWorkspaceId, devBootstrapProjectId, devMmJiraCreateConfigurationIds.binding]) as
      { current_published_version: number | null }[];
    if (!bindings.length || bindings[0]?.current_published_version === null) return;
    if (bindings.length !== 1 || bindings[0]!.current_published_version !== 1) throw invalid();
    const headers = await manager.query(`SELECT current_version,current_hash,kind,state FROM runtime_configuration_headers
      WHERE workspace_id=$1 AND configuration_id='mm-jira-create-binding' FOR SHARE`,
    [devBootstrapWorkspaceId]) as { current_version: number; current_hash: `sha256:${string}`; kind: string; state: string }[];
    const head = headers[0];
    if (headers.length !== 1 || !head || head.kind !== "CONNECTOR_BINDING" || head.state !== "PUBLISHED" || head.current_version !== 1)
      throw invalid();
    deployment = { ...deployment, connectorBindings: [...deployment.connectorBindings,
      { provider: "jira", ref: { id: "mm-jira-create-binding", version: 1, contentHash: head.current_hash } }] };
    if (!devMmCreateBindingsAllowed(deployment, { ...env, AWP_DEV_MM_JIRA_CREATE_ENABLED: "true" })) throw invalid();
  }
  const repository = new RuntimeConfigurationRepository();
  const project = async (id: string) => {
    const binding = deployment.connectorBindings.find((entry) => entry.ref.id === id);
    if (!binding) throw invalid();
    const publication = await repository.current(manager,
      { workspaceId: devBootstrapWorkspaceId, projectId: devBootstrapProjectId }, binding.ref, "CONNECTOR_BINDING");
    if (publication.publishedBy !== actorId || publication.projectIds.length !== 1 ||
      publication.document.provider !== "jira" || !Array.isArray(publication.document.projects) ||
      publication.document.projects.length !== 1) throw invalid();
    const value = publication.document.projects[0] as Record<string, unknown>;
    if (!value || value.projectId !== devBootstrapProjectId || value.connectorKey !== "jira.operational-authority" ||
      value.endpoint !== "https://tasks.sberdevices.ru") throw invalid();
    return value;
  };
  const primary = await project("qa-jira-binding");
  const additional = await project("mm-jira-create-binding");
  const bindingRef = additional.integrationBindingRef as ExactRevisionRef;
  const profileRef = additional.profileRef as ExactRevisionRef;
  const connectionRef = additional.connectionRef as ExactRevisionRef;
  const primaryConnectionRef = primary.connectionRef as ExactRevisionRef;
  [bindingRef, profileRef, connectionRef, primaryConnectionRef].forEach(assertExactRevisionRef);
  if (bindingRef.id !== devMmJiraCreateConfigurationIds.binding || bindingRef.version !== 1 ||
    profileRef.id !== devMmJiraCreateConfigurationIds.profile || profileRef.version !== 1 ||
    connectionRef.id !== devJiraConfigurationIds.connection || connectionRef.version !== 1 ||
    !samePilotRef(connectionRef, primaryConnectionRef)) throw invalid();
  const rows = await manager.query(`SELECT h.key,h.current_published_version,r.status,r.content,r.content_hash
    FROM project_integration_binding_headers h JOIN project_integration_binding_revisions r
      ON r.workspace_id=h.workspace_id AND r.project_id=h.project_id AND r.header_id=h.id AND r.version=1
    WHERE h.workspace_id=$1 AND h.project_id=$2 AND h.id=$3 FOR UPDATE OF h`,
  [devBootstrapWorkspaceId, devBootstrapProjectId, bindingRef.id]) as {
    key: string; current_published_version: number | null; status: string;
    content: Record<string, unknown>; content_hash: string;
  }[];
  const row = rows[0];
  if (rows.length !== 1 || !row || row.key !== "dev-mm-jira-create-project-binding" ||
    row.current_published_version !== 1 || row.status !== "PUBLISHED" || row.content.createdBy !== actorId ||
    row.content_hash !== bindingRef.contentHash ||
    integrationConfigurationHash("project_integration_binding", row.content) !== bindingRef.contentHash)
    throw invalid();
  await manager.query(`UPDATE project_integration_binding_headers
    SET current_published_version=NULL,row_version=row_version+1
    WHERE workspace_id=$1 AND project_id=$2 AND id=$3`,
  [devBootstrapWorkspaceId, devBootstrapProjectId, bindingRef.id]);
  await manager.query(`UPDATE dev_mm_create_drafts
    SET state=CASE WHEN state='CONFIRMED' THEN 'NOT_SENT' ELSE 'CANCELLED' END,updated_at=clock_timestamp()
    WHERE workspace_id=$1 AND project_id=$2 AND state IN ('PREPARED','PRESENTED','CONFIRMED')`,
  [devBootstrapWorkspaceId, devBootstrapProjectId]);
  const correlation = randomUUID();
  await manager.query(`INSERT INTO audit_events(id,workspace_id,project_id,occurred_at,actor,action,outcome,
    reason_code,correlation_id,causation_id,authorization_basis,classification_key,attributes)
    VALUES($1,$2,$3,clock_timestamp(),$4,'jira-binding.suspend','SUCCEEDED','DEV_MM_CREATE_DISABLED',
      $5,$5,NULL,'INTERNAL',$6)`,
  [randomUUID(), devBootstrapWorkspaceId, devBootstrapProjectId,
    { kind: "SERVICE", principalId: actorId, serviceKey: "dev-runtime-bootstrap" }, correlation, { ref: bindingRef }]);
}
