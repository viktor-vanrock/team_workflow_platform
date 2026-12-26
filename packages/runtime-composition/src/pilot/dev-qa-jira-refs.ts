import type { DataSource } from "typeorm";

import { qaAggregateSnapshotHash } from "@awp/competency-qa/node";
import { assertExactRevisionRef, type ExactRevisionRef } from "@awp/platform-core";

import { devMattermostEnabled } from "../mattermost/dev-mattermost-policy.ts";
import { integrationConfigurationHash } from "../onboarding/configuration-hash.ts";
import { type DeploymentPolicy, devJiraOnlyWorker, devMmCreateBindingsAllowed } from "./deployment-config.ts";
import { devGitLabEnabled } from "./dev-gitlab-network.ts";
import { devQaProjectId, devQaWorkspaceId } from "./dev-qa-config.ts";
import { PublishedDeploymentReferences } from "./published-deployment-references.ts";

/** Load only current, hash-verified demo revisions selected by the published deployment. */
export async function loadDevQaJiraRefs(
  source: DataSource,
  deployment: DeploymentPolicy,
  env: NodeJS.ProcessEnv,
  component: "api" | "worker" = "api",
) {
  const fail = (): never => {
    throw new Error("CORPORATE_QA_DEV_JIRA_REFS_INVALID");
  };
  const jiraBindings = deployment.connectorBindings.filter((entry) => entry.provider === "jira");
  const mattermostBindings = deployment.connectorBindings.filter(
    (entry) => entry.provider === "mattermost",
  );
  const gitlabBindings = deployment.connectorBindings.filter((entry) => entry.provider === "gitlab");
  const createEnabled = devMmCreateBindingsAllowed(deployment, env);
  const qaJira = jiraBindings.filter((entry) => entry.ref.id === "qa-jira-binding");
  const gitlabAllowed = gitlabBindings.length === 0 ||
    (gitlabBindings.length === 1 && gitlabBindings[0]?.ref.id === "qa-gitlab-read-binding" &&
      devGitLabEnabled(env, { workspaceId: deployment.workspaceId, projectId: deployment.projectIds[0] ?? "" }));
  const jiraOnly = !createEnabled && deployment.connectorBindings.length === 1 + gitlabBindings.length;
  const jiraAndMattermost =
    deployment.connectorBindings.length === (createEnabled ? 3 : 2) + gitlabBindings.length &&
    mattermostBindings.length === 1 &&
    devMattermostEnabled(env, {
      workspaceId: deployment.workspaceId,
      projectId: deployment.projectIds[0] ?? "",
    });
  if (
    env.AWP_ENVIRONMENT !== "NON_PROD" ||
    env.AWP_SUPERADMIN_ENVIRONMENT !== "dev" ||
    !(component === "api" ? env.AWP_QA_WITHOUT_PROVIDERS_DEV === "true" : devJiraOnlyWorker({ component, env })) ||
    deployment.workspaceId !== devQaWorkspaceId ||
    deployment.projectIds.length !== 1 ||
    deployment.projectIds[0] !== devQaProjectId ||
    !gitlabAllowed ||
    (!jiraOnly && !jiraAndMattermost) ||
    (jiraBindings.length !== 1 && !createEnabled) ||
    qaJira.length !== 1
  )
    return fail();
  const approved = await new PublishedDeploymentReferences(source, deployment, 5000, {
    component,
    env,
  }).load(deployment, AbortSignal.timeout(5000));
  const bindings = approved.publications.filter(
    (row) => row.kind === "CONNECTOR_BINDING" && row.ref.id === qaJira[0]!.ref.id,
  );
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
  if (mappingRef.id !== "0f8d6676-95bd-4fc2-bda8-bf6d9f149102" || mappingRef.version !== 1)
    return fail();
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

/** Resolve QA context and policy heads as well as the deployment's connector revisions. */
export async function loadDevQaPublishedPins(
  source: DataSource,
  deployment: DeploymentPolicy,
  env: NodeJS.ProcessEnv,
) {
  const refs = await loadDevQaJiraRefs(source, deployment, env);
  const { resolvePublishedQaProjectConfiguration } =
    await import("../jira/qa-local-project-configuration.ts");
  const scope = { workspaceId: devQaWorkspaceId, projectId: devQaProjectId };
  const selected = await resolvePublishedQaProjectConfiguration(source, scope,
    devMmCreateBindingsAllowed(deployment, env) ? { mattermostCreateBinding: true } : undefined);
  if (
    selected.bindingRef.id !== refs.bindingRef.id ||
    selected.bindingRef.version !== refs.bindingRef.version ||
    selected.profileRef.id !== refs.profileRef.id ||
    selected.profileRef.version !== refs.profileRef.version ||
    selected.authorityScopeKey !== "qa.demo"
  )
    throw new Error("CORPORATE_QA_DEV_PINS_INVALID");
  const contexts = (await source.query(
    `SELECT v.version,v.content_hash,v.content FROM qa_project_contexts h
     JOIN qa_project_context_versions v ON v.id=h.current_published_version_id AND v.workspace_id=h.workspace_id AND v.project_id=h.project_id
     WHERE h.workspace_id=$1 AND h.project_id=$2 AND h.id=$3`,
    [scope.workspaceId, scope.projectId, selected.projectContextId],
  )) as { version: number; content_hash: `sha256:${string}`; content: Record<string, unknown> }[];
  if (contexts.length !== 1) throw new Error("CORPORATE_QA_DEV_CONTEXT_REQUIRED");
  const context = contexts[0]!;
  const riskPolicyRef = context.content.riskReviewPolicyRef as ExactRevisionRef;
  assertExactRevisionRef(riskPolicyRef);
  const policies = (await source.query(
    `SELECT v.content,v.content_hash FROM qa_risk_review_policies h
     JOIN qa_risk_review_policy_versions v ON v.id=h.current_published_version_id AND v.workspace_id=h.workspace_id AND v.project_id=h.project_id
     WHERE h.workspace_id=$1 AND h.project_id=$2 AND h.id=$3 AND v.version=$4 AND v.content_hash=$5`,
    [
      scope.workspaceId,
      scope.projectId,
      riskPolicyRef.id,
      riskPolicyRef.version,
      riskPolicyRef.contentHash,
    ],
  )) as { content: Record<string, unknown>; content_hash: string }[];
  if (policies.length !== 1) throw new Error("CORPORATE_QA_DEV_RISK_POLICY_REQUIRED");
  const { contentHash, ...body } = policies[0]!.content;
  if (
    contentHash !== riskPolicyRef.contentHash ||
    qaAggregateSnapshotHash(body as never) !== contentHash ||
    body.workspaceId !== scope.workspaceId ||
    body.projectId !== scope.projectId ||
    body.policyId !== riskPolicyRef.id
  )
    throw new Error("CORPORATE_QA_DEV_RISK_POLICY_INVALID");
  const profiles = (await source.query(
    `SELECT r.content FROM connector_profile_headers h JOIN connector_profile_revisions r
     ON r.workspace_id=h.workspace_id AND r.header_id=h.id AND r.version=h.current_published_version
     WHERE h.workspace_id=$1 AND h.id=$2 AND r.version=$3 AND r.content_hash=$4 AND r.status='PUBLISHED'`,
    [scope.workspaceId, refs.profileRef.id, refs.profileRef.version, refs.profileRef.contentHash],
  )) as {
    content: {
      profileConfiguration: {
        value: {
          project: { id: string };
          issueType: { id: string };
          reconciliation: { freshnessTargetSeconds: number };
        };
      };
    };
  }[];
  const config = profiles[0]?.content.profileConfiguration?.value;
  if (!config || profiles.length !== 1) throw new Error("CORPORATE_QA_DEV_PINS_INVALID");
  return {
    ...refs,
    contextRef: {
      id: selected.projectContextId,
      version: context.version,
      contentHash: context.content_hash,
    },
    riskPolicyRef,
    authorityScopeKey: selected.authorityScopeKey,
    externalProjectId: config.project?.id,
    externalIssueTypeId: config.issueType?.id,
    maximumProjectionAgeMs: config.reconciliation?.freshnessTargetSeconds * 1000,
  };
}
