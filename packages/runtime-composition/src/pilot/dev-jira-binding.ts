import type { DataSource } from "typeorm";

import { assertExactRevisionRef, pilotContentHash, type ExactRevisionRef } from "@awp/platform-core";
import type { RuntimeConfigurationPublication } from "@awp/platform-persistence-typeorm";

import { devMattermostEnabled } from "../mattermost/dev-mattermost-policy.ts";
import { loadDevMmCreatePublishedTarget } from "../jira/dev-mm-create-published-target.ts";
import { integrationConfigurationHash } from "../onboarding/configuration-hash.ts";
import { devMmCreateBindingsAllowed, type DeploymentPolicy } from "./deployment-config.ts";
import { devGitLabEnabled } from "./dev-gitlab-network.ts";
import { devQaProjectId, devQaWorkspaceId } from "./dev-qa-config.ts";

/** Only the fixed, published create-only demo binding may be selected for dev QA. */
export async function assertDevJiraBinding(
  source: DataSource,
  deployment: DeploymentPolicy,
  publications: readonly RuntimeConfigurationPublication[],
  env: NodeJS.ProcessEnv = {},
): Promise<void> {
  const fail = (): never => {
    throw new Error("CORPORATE_QA_DEV_JIRA_BINDING_INVALID");
  };
  const jira = deployment.connectorBindings.filter((entry) => entry.provider === "jira");
  const mattermost = deployment.connectorBindings.filter((entry) => entry.provider === "mattermost");
  const gitlab = deployment.connectorBindings.filter((entry) => entry.provider === "gitlab");
  const createAllowed = devMmCreateBindingsAllowed(deployment, env);
  const qaJira = jira.find((entry) => entry.ref.id === "qa-jira-binding");
  const gitlabAllowed = gitlab.length === 0 || (gitlab.length === 1 &&
    devGitLabEnabled(env, { workspaceId: deployment.workspaceId, projectId: deployment.projectIds[0] ?? "" }));
  const combined = deployment.connectorBindings.length === 2 + gitlab.length + Number(createAllowed) && jira.length === 1 + Number(createAllowed) && mattermost.length === 1 &&
    devMattermostEnabled(env, { workspaceId: deployment.workspaceId, projectId: deployment.projectIds[0] ?? "" });
  if (
    deployment.workspaceId !== devQaWorkspaceId ||
    deployment.projectIds.length !== 1 ||
    deployment.projectIds[0] !== devQaProjectId ||
    !gitlabAllowed || (deployment.connectorBindings.length !== 1 + gitlab.length && !combined) ||
    jira.length !== 1 + Number(createAllowed) || !qaJira
  )
    fail();
  const bindings = publications.filter((row) => row.kind === "CONNECTOR_BINDING" && row.ref.id === qaJira!.ref.id);
  const publication = bindings[0];
  if (
    bindings.length !== 1 ||
    !publication ||
    pilotContentHash(publication.ref) !== pilotContentHash(qaJira!.ref) ||
    publication.ref.id !== "qa-jira-binding" ||
    publication.document.provider !== "jira"
  )
    fail();
  if (combined) {
    if (publications.filter((row) => row.kind === "CONNECTOR_BINDING").length !== 2 + gitlab.length + Number(createAllowed)) fail();
    const matches = publications.filter((row) => row.kind === "CONNECTOR_BINDING" && row.ref.id === mattermost[0]!.ref.id);
    const mm = matches[0];
    const projects = mm?.document.projects;
    if (matches.length !== 1 || !mm || mm.ref.id !== "qa-mattermost-binding" ||
      pilotContentHash(mm.ref) !== pilotContentHash(mattermost[0]!.ref) || mm.document.provider !== "mattermost" ||
      !Array.isArray(projects) || projects.length !== 1 || !projects[0] ||
      typeof projects[0] !== "object" || Array.isArray(projects[0])) fail();
    const project = (projects as readonly unknown[])[0] as Record<string, unknown>;
    const mmBinding = project.integrationBindingRef as { id?: unknown };
    if (project.projectId !== devQaProjectId || project.connectorKey !== "mattermost.hermes-intake" ||
      project.endpoint !== "https://mm.sberdevices.ru" || mmBinding?.id !== "0f8d6676-95bd-4fc2-bda8-bf6d9f149204") fail();
  } else if (publications.filter((row) => row.kind === "CONNECTOR_BINDING").length !== 1 + gitlab.length) fail();
  if (gitlab.length) {
    const matches = publications.filter((row) => row.kind === "CONNECTOR_BINDING" && row.ref.id === gitlab[0]!.ref.id);
    const value = matches[0];
    const projects = value?.document.projects;
    if (matches.length !== 1 || !value || value.ref.id !== "qa-gitlab-read-binding" ||
      pilotContentHash(value.ref) !== pilotContentHash(gitlab[0]!.ref) || value.document.provider !== "gitlab" ||
      !Array.isArray(projects) || projects.length !== 1 || !projects[0] ||
      typeof projects[0] !== "object" || Array.isArray(projects[0])) fail();
    const gitlabProject = (projects as readonly unknown[])[0] as Record<string, unknown>;
    const gitlabBinding = gitlabProject.integrationBindingRef as { id?: unknown };
    if (gitlabProject.projectId !== devQaProjectId || gitlabProject.connectorKey !== "gitlab.automated-validation" ||
      gitlabProject.endpoint !== "https://git.sberdevices.ru" || gitlabBinding?.id !== "0f8d6676-95bd-4fc2-bda8-bf6d9f149304") fail();
  }
  const projects = publication!.document.projects;
  if (!Array.isArray(projects) || projects.length !== 1) fail();
  const project = (projects as readonly unknown[])[0] as Record<string, unknown>;
  const ref = project.integrationBindingRef as { id: string; version: number; contentHash: string };
  const profile = project.profileRef as { id: string; version: number; contentHash: string };
  const connection = project.connectionRef as { id: string; version: number; contentHash: string };
  if (
    project.projectId !== devQaProjectId ||
    project.connectorKey !== "jira.operational-authority" ||
    project.endpoint !== "https://tasks.sberdevices.ru" ||
    ref?.id !== "0f8d6676-95bd-4fc2-bda8-bf6d9f149104" ||
    profile?.id !== "0f8d6676-95bd-4fc2-bda8-bf6d9f149103" ||
    connection?.id !== "0f8d6676-95bd-4fc2-bda8-bf6d9f149101"
  )
    fail();
  const heads = (await source.query(
    "SELECT id FROM project_integration_binding_headers h WHERE h.workspace_id=$1 AND h.project_id=$2 AND (h.current_published_version IS NOT NULL OR EXISTS (SELECT 1 FROM project_integration_binding_revisions r WHERE r.workspace_id=h.workspace_id AND r.project_id=h.project_id AND r.header_id=h.id AND r.status='PUBLISHED'))",
    [devQaWorkspaceId, devQaProjectId],
  )) as { id: string }[];
  const allowedHeads = [ref.id, ...(combined ? ["0f8d6676-95bd-4fc2-bda8-bf6d9f149204"] : []),
    ...(createAllowed ? ["0f8d6676-95bd-4fc2-bda8-bf6d9f149107"] : []),
    ...(gitlab.length ? ["0f8d6676-95bd-4fc2-bda8-bf6d9f149304"] : [])];
  if (heads.length !== allowedHeads.length || new Set(heads.map((head) => head.id)).size !== allowedHeads.length ||
    heads.some((head) => !allowedHeads.includes(head.id))) fail();
  const rows = (await source.query(
    `SELECT b.content AS binding, p.content AS profile FROM project_integration_binding_headers h JOIN project_integration_binding_revisions b ON b.workspace_id=h.workspace_id AND b.project_id=h.project_id AND b.header_id=h.id AND b.version=h.current_published_version AND b.status='PUBLISHED' JOIN connector_profile_headers ph ON ph.workspace_id=h.workspace_id AND ph.id=$6 JOIN connector_profile_revisions p ON p.workspace_id=ph.workspace_id AND p.header_id=ph.id AND p.version=ph.current_published_version AND p.status='PUBLISHED' WHERE h.workspace_id=$1 AND h.project_id=$2 AND h.id=$3 AND b.version=$4 AND b.content_hash=$5 AND p.version=$7 AND p.content_hash=$8`,
    [
      devQaWorkspaceId,
      devQaProjectId,
      ref.id,
      ref.version,
      ref.contentHash,
      profile.id,
      profile.version,
      profile.contentHash,
    ],
  )) as {
    binding: {
      entries: {
        logicalRole: string;
        capabilityKey: string;
        exactContractVersion: string;
        environmentScope: string;
        profileRef: { id: string; version: number };
      }[];
    };
    profile: {
      connectionRef: { id: string; version: number };
      profileConfiguration: { value: { projectDiscriminatorStrategy: string } };
      capabilityConfigurations: { capabilityKey: string; operations: { operation: string }[] }[];
    };
  }[];
  const value = rows[0];
  const connections = (await source.query(
    `SELECT r.content,r.content_hash FROM connection_headers h JOIN connection_revisions r ON r.workspace_id=h.workspace_id AND r.header_id=h.id AND r.version=h.current_published_version AND r.status='PUBLISHED' WHERE h.workspace_id=$1 AND h.id=$2 AND r.version=$3 AND r.content_hash=$4`,
    [devQaWorkspaceId, connection.id, connection.version, connection.contentHash],
  )) as { content: Record<string, unknown>; content_hash: string }[];
  if (
    rows.length !== 1 ||
    !value ||
    integrationConfigurationHash(
      "project_integration_binding",
      value.binding as unknown as Record<string, unknown>,
    ) !== ref.contentHash ||
    integrationConfigurationHash(
      "connector_profile",
      value.profile as unknown as Record<string, unknown>,
    ) !== profile.contentHash ||
    connections.length !== 1 ||
    integrationConfigurationHash("connection", connections[0]!.content) !==
      connection.contentHash ||
    connections[0]!.content.endpoint !== "https://tasks.sberdevices.ru" ||
    value.profile.profileConfiguration?.value?.projectDiscriminatorStrategy !== "LABEL" ||
    value.profile.connectionRef?.id !== connection.id ||
    value.profile.connectionRef?.version !== connection.version ||
    value.profile.capabilityConfigurations?.length !== 1 ||
    value.profile.capabilityConfigurations[0]?.capabilityKey !== "operational-work-item" ||
    value.profile.capabilityConfigurations[0]?.operations?.length !== 2 ||
    !["request.create", "request.read"].every((operation) =>
      value.profile.capabilityConfigurations[0]?.operations.some((entry) => entry.operation === operation),
    ) ||
    !Array.isArray(value.binding.entries) ||
    value.binding.entries.length !== 2 ||
    new Set(value.binding.entries.map((entry) => entry.logicalRole)).size !== 2 ||
    value.binding.entries.some(
      (entry) =>
        !["QA_REQUEST_AUTHORITY", "SOURCE_CONTEXT"].includes(entry.logicalRole) ||
        entry.capabilityKey !== "operational-work-item" ||
        entry.exactContractVersion !== "1.0.0" ||
        entry.environmentScope !== "NON_PROD",
    ) ||
    value.binding.entries.some(
      (entry) =>
        entry.profileRef?.id !== profile.id || entry.profileRef.version !== profile.version,
    )
  )
    fail();
  if (createAllowed) {
    const selected = jira.find((entry) => entry.ref.id === "mm-jira-create-binding")!;
    const matches = publications.filter((row) => row.kind === "CONNECTOR_BINDING" && row.ref.id === selected.ref.id);
    const selectedPublication = matches[0];
    const selectedProjects = selectedPublication?.document.projects;
    if (matches.length !== 1 || !selectedPublication || selectedPublication.document.provider !== "jira" ||
      pilotContentHash(selectedPublication.ref) !== pilotContentHash(selected.ref) ||
      !Array.isArray(selectedProjects) || selectedProjects.length !== 1 || !selectedProjects[0] ||
      typeof selectedProjects[0] !== "object" || Array.isArray(selectedProjects[0])) fail();
    const selectedProject = (selectedProjects as readonly unknown[])[0] as Record<string, unknown>;
    const selectedRef = selectedProject.integrationBindingRef as ExactRevisionRef;
    const selectedProfile = selectedProject.profileRef as ExactRevisionRef;
    const selectedConnection = selectedProject.connectionRef as ExactRevisionRef;
    try { [selectedRef, selectedProfile, selectedConnection].forEach(assertExactRevisionRef); }
    catch { fail(); }
    if (selectedProject.projectId !== devQaProjectId || selectedProject.connectorKey !== "jira.operational-authority" ||
      selectedProject.endpoint !== "https://tasks.sberdevices.ru" ||
      selectedRef.id !== "0f8d6676-95bd-4fc2-bda8-bf6d9f149107" ||
      selectedProfile.id !== "0f8d6676-95bd-4fc2-bda8-bf6d9f149106" ||
      selectedRef.version !== 1 || selectedProfile.version !== 1 ||
      pilotContentHash(selectedConnection) !== pilotContentHash(connection)) fail();
    const selectedRows = (await source.query(
      `SELECT b.content AS binding, p.content AS profile FROM project_integration_binding_headers h JOIN project_integration_binding_revisions b ON b.workspace_id=h.workspace_id AND b.project_id=h.project_id AND b.header_id=h.id AND b.version=h.current_published_version AND b.status='PUBLISHED' JOIN connector_profile_headers ph ON ph.workspace_id=h.workspace_id AND ph.id=$6 JOIN connector_profile_revisions p ON p.workspace_id=ph.workspace_id AND p.header_id=ph.id AND p.version=ph.current_published_version AND p.status='PUBLISHED' WHERE h.workspace_id=$1 AND h.project_id=$2 AND h.id=$3 AND b.version=$4 AND b.content_hash=$5 AND p.version=$7 AND p.content_hash=$8`,
      [devQaWorkspaceId, devQaProjectId, selectedRef.id, selectedRef.version, selectedRef.contentHash,
        selectedProfile.id, selectedProfile.version, selectedProfile.contentHash],
    )) as { binding: NonNullable<typeof value>["binding"]; profile: NonNullable<typeof value>["profile"] & { mappingRef: ExactRevisionRef } }[];
    const selectedValue = selectedRows[0];
    if (selectedRows.length !== 1 || !selectedValue ||
      integrationConfigurationHash("project_integration_binding", selectedValue.binding as unknown as Record<string, unknown>) !== selectedRef.contentHash ||
      integrationConfigurationHash("connector_profile", selectedValue.profile as unknown as Record<string, unknown>) !== selectedProfile.contentHash ||
      selectedValue.profile.connectionRef?.id !== connection.id || selectedValue.profile.connectionRef?.version !== connection.version ||
      !Array.isArray(selectedValue.binding.entries) || selectedValue.binding.entries.length !== 2 ||
      new Set(selectedValue.binding.entries.map((entry) => entry.logicalRole)).size !== 2 ||
      selectedValue.binding.entries.some((entry) => !["QA_REQUEST_AUTHORITY", "SOURCE_CONTEXT"].includes(entry.logicalRole) ||
        entry.capabilityKey !== "operational-work-item" || entry.exactContractVersion !== "1.0.0" ||
        entry.environmentScope !== "NON_PROD" || entry.profileRef?.id !== selectedProfile.id ||
        entry.profileRef.version !== selectedProfile.version) ||
      selectedValue.profile.mappingRef?.id !== "0f8d6676-95bd-4fc2-bda8-bf6d9f149105" ||
      selectedValue.profile.mappingRef?.version !== 1) fail();
    try {
      await loadDevMmCreatePublishedTarget({ source, workspaceId: devQaWorkspaceId,
        profileRef: selectedProfile, mappingRef: selectedValue!.profile.mappingRef });
    } catch { fail(); }
  }
}
