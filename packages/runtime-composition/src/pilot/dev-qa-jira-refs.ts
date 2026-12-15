import type { DataSource } from "typeorm";

import { assertExactRevisionRef, type ExactRevisionRef } from "@awp/platform-core";

import { integrationConfigurationHash } from "../onboarding/configuration-hash.ts";
import type { DeploymentPolicy } from "./deployment-config.ts";
import { devQaProjectId, devQaWorkspaceId } from "./dev-qa-config.ts";
import { PublishedDeploymentReferences } from "./published-deployment-references.ts";

/** Load only current, hash-verified demo revisions selected by the published deployment. */
export async function loadDevQaJiraRefs(
  source: DataSource,
  deployment: DeploymentPolicy,
  env: NodeJS.ProcessEnv,
) {
  const fail = (): never => {
    throw new Error("CORPORATE_QA_DEV_JIRA_REFS_INVALID");
  };
  if (
    env.AWP_ENVIRONMENT !== "NON_PROD" ||
    env.AWP_SUPERADMIN_ENVIRONMENT !== "dev" ||
    env.AWP_QA_WITHOUT_PROVIDERS_DEV !== "true" ||
    deployment.workspaceId !== devQaWorkspaceId ||
    deployment.projectIds.length !== 1 ||
    deployment.projectIds[0] !== devQaProjectId ||
    deployment.connectorBindings.length !== 1 ||
    deployment.connectorBindings[0]?.provider !== "jira" ||
    deployment.connectorBindings[0]?.ref.id !== "qa-jira-binding"
  )
    return fail();
  const approved = await new PublishedDeploymentReferences(source, deployment, 5000, {
    component: "api",
    env,
  }).load(deployment, AbortSignal.timeout(5000));
  const bindings = approved.publications.filter((row) => row.kind === "CONNECTOR_BINDING");
  const projects = bindings[0]?.document.projects;
  if (bindings.length !== 1 || !Array.isArray(projects) || projects.length !== 1) return fail();
  const project = projects[0] as Record<string, unknown>;
  if (project.projectId !== devQaProjectId) return fail();
  const bindingRef = project.integrationBindingRef as ExactRevisionRef;
  const profileRef = project.profileRef as ExactRevisionRef;
  const connectionRef = project.connectionRef as ExactRevisionRef;
  try {
    [bindingRef, profileRef, connectionRef].forEach(assertExactRevisionRef);
  } catch {
    return fail();
  }
  if (
    bindingRef.id !== "0f8d6676-95bd-4fc2-bda8-bf6d9f149104" ||
    profileRef.id !== "0f8d6676-95bd-4fc2-bda8-bf6d9f149103" ||
    connectionRef.id !== "0f8d6676-95bd-4fc2-bda8-bf6d9f149101" ||
    [bindingRef, profileRef, connectionRef].some((ref) => ref.version !== 1)
  )
    return fail();
  const profiles = (await source.query(
    `SELECT r.content FROM connector_profile_headers h JOIN connector_profile_revisions r
       ON r.workspace_id=h.workspace_id AND r.header_id=h.id AND r.version=h.current_published_version
     WHERE h.workspace_id=$1 AND h.id=$2 AND r.version=$3 AND r.content_hash=$4 AND r.status='PUBLISHED'`,
    [devQaWorkspaceId, profileRef.id, profileRef.version, profileRef.contentHash],
  )) as { content: Record<string, unknown> }[];
  if (
    profiles.length !== 1 ||
    integrationConfigurationHash("connector_profile", profiles[0]!.content) !==
      profileRef.contentHash
  )
    return fail();
  const mappingRef = profiles[0]!.content.mappingRef as ExactRevisionRef;
  try {
    assertExactRevisionRef(mappingRef);
  } catch {
    return fail();
  }
  const mappings = (await source.query(
    `SELECT r.content FROM connector_mapping_headers h JOIN connector_mapping_revisions r
       ON r.workspace_id=h.workspace_id AND r.header_id=h.id AND r.version=h.current_published_version
     WHERE h.workspace_id=$1 AND h.id=$2 AND r.version=$3 AND r.content_hash=$4 AND r.status='PUBLISHED'`,
    [devQaWorkspaceId, mappingRef.id, mappingRef.version, mappingRef.contentHash],
  )) as { content: Record<string, unknown> }[];
  if (
    mappings.length !== 1 ||
    integrationConfigurationHash("connector_mapping", mappings[0]!.content) !==
      mappingRef.contentHash
  )
    return fail();
  return { bindingRef, profileRef, mappingRef, connectionRef };
}
