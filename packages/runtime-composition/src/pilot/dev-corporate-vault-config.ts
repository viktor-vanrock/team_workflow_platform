import type { DataSource } from "typeorm";

import { assertExactRevisionRef, pilotContentHash, type ExactRevisionRef } from "@awp/platform-core";

import { devMattermostEnabled, devMattermostEndpoint } from "../mattermost/dev-mattermost-policy.ts";
import type { DeploymentPolicy } from "./deployment-config.ts";
import { devBootstrapJiraEndpoint } from "./dev-jira-network.ts";
import { loadDevQaJiraRefs } from "./dev-qa-jira-refs.ts";
import { PublishedDeploymentReferences } from "./published-deployment-references.ts";

export const devVaultFields = Object.freeze({
  JIRA: "JIRA_TOKEN",
  GITLAB: "GITLAB_TOKEN",
  MATTERMOST: "MATTERMOST_BOT_TOKEN",
});

/** Produces non-secret configuration only for the fixed published demo connector. */
export async function generateDevCorporateVaultConfig(
  source: DataSource,
  deployment: DeploymentPolicy,
  env: NodeJS.ProcessEnv,
  component: "api" | "worker" = "api",
) {
  if (env.AWP_ENVIRONMENT !== "NON_PROD" || env.AWP_SUPERADMIN_ENVIRONMENT !== "dev")
    throw new Error("DEV_VAULT_CONFIG_ENVIRONMENT_DENIED");
  const refs = await loadDevQaJiraRefs(source, deployment, env, component);
  const identity = (await source.query(
    "SELECT id,kind FROM identities WHERE issuer='urn:awp:bootstrap' AND subject='dev-jira-connector'",
  )) as { id: string; kind: string }[];
  if (identity.length !== 1 || identity[0]!.kind !== "SERVICE")
    throw new Error("DEV_VAULT_CONFIG_IDENTITY_REQUIRED");
  const network = (await source.query(
    "SELECT r.semantic_body FROM runtime_configuration_headers h JOIN runtime_configuration_revisions r ON r.workspace_id=h.workspace_id AND r.configuration_id=h.configuration_id AND r.version=h.current_version AND r.content_hash=h.current_hash WHERE h.workspace_id=$1 AND h.configuration_id=$2 AND h.state='PUBLISHED'",
    [deployment.workspaceId, deployment.networkPolicyRef.id],
  )) as { semantic_body: { validUntil: string } }[];
  if (
    network.length !== 1 ||
    !Number.isFinite(Date.parse(network[0]!.semantic_body.validUntil)) ||
    Date.parse(network[0]!.semantic_body.validUntil) <= Date.now()
  )
    throw new Error("DEV_VAULT_CONFIG_NETWORK_REQUIRED");
  const workspaceId = deployment.workspaceId,
    projectId = deployment.projectIds[0]!,
    servicePrincipalId = identity[0]!.id;
  const binding = {
    workspaceId,
    projectId,
    servicePrincipalId,
    provider: "JIRA",
    ref: refs.bindingRef,
    profileRef: refs.profileRef,
    connectionRef: refs.connectionRef,
    policyRef: deployment.secretResolverPolicyRef,
    mode: "CORPORATE",
    endpoint: "https://tasks.sberdevices.ru",
    expiresAt: network[0]!.semantic_body.validUntil,
    routes: devBootstrapJiraEndpoint().routes.flatMap((route) =>
      route.methods.map((method) => ({
        method,
        path: route.path,
        match: route.match,
        purpose: method === "GET" ? "CONNECTOR_READ" : "CONNECTOR_WRITE",
      })),
    ),
  };
  const credentials = (["CONNECTOR_READ", "CONNECTOR_WRITE"] as const).map((purpose) => {
    const use = {
      workspaceId,
      projectId,
      servicePrincipalId,
      purpose,
      profileRef: refs.profileRef,
      connectionRef: refs.connectionRef,
      policyRef: deployment.secretResolverPolicyRef,
    };
    const body = {
      secretRef:
        purpose === "CONNECTOR_READ" ? "secretref://dev/jira" : "secretref://dev/jira-write",
      use,
      mount: "rndml",
      path: "team-workflow-platform/workspace",
      field: devVaultFields.JIRA,
      sharedCredential: true as const,
      maximumLeaseMs: 1000,
    };
    const mapping = {
      ref: {
        id: `dev-jira-vault-${purpose.toLowerCase()}`,
        version: 1,
        contentHash: pilotContentHash(body),
      },
      ...body,
    };
    return {
      credential: { authentication: "BEARER", mapping },
      approvedMappingHash: pilotContentHash(mapping),
    };
  });
  const mattermostPin = deployment.connectorBindings.find((entry) => entry.provider === "mattermost");
  let mattermostConnector;
  if (mattermostPin) {
    if (!devMattermostEnabled(env, { workspaceId, projectId }) || mattermostPin.ref.id !== "qa-mattermost-binding")
      throw new Error("DEV_VAULT_CONFIG_MATTERMOST_SCOPE_DENIED");
    const publications = await new PublishedDeploymentReferences(source, deployment, 5000, { component, env })
      .load(deployment, AbortSignal.timeout(5000));
    const rows = publications.publications.filter((row) => row.kind === "CONNECTOR_BINDING" &&
      row.ref.id === mattermostPin.ref.id && row.document.provider === "mattermost");
    const projects = rows[0]?.document.projects;
    if (rows.length !== 1 || !Array.isArray(projects) || projects.length !== 1 ||
      !projects[0] || typeof projects[0] !== "object" || Array.isArray(projects[0]))
      throw new Error("DEV_VAULT_CONFIG_MATTERMOST_BINDING_INVALID");
    const project = projects[0] as Record<string, unknown>;
    const integrationBindingRef = project.integrationBindingRef as ExactRevisionRef;
    const profileRef = project.profileRef as ExactRevisionRef;
    const connectionRef = project.connectionRef as ExactRevisionRef;
    try { [integrationBindingRef, profileRef, connectionRef].forEach(assertExactRevisionRef); }
    catch { throw new Error("DEV_VAULT_CONFIG_MATTERMOST_BINDING_INVALID"); }
    if (project.projectId !== projectId || project.endpoint !== devMattermostEndpoint().origin ||
      integrationBindingRef.id !== "0f8d6676-95bd-4fc2-bda8-bf6d9f149204" ||
      profileRef.id !== "0f8d6676-95bd-4fc2-bda8-bf6d9f149203" ||
      connectionRef.id !== "0f8d6676-95bd-4fc2-bda8-bf6d9f149201" ||
      [integrationBindingRef, profileRef, connectionRef].some((ref) => ref.version !== 1))
      throw new Error("DEV_VAULT_CONFIG_MATTERMOST_BINDING_INVALID");
    const identities = (await source.query(
      "SELECT id,kind FROM identities WHERE issuer='urn:awp:bootstrap' AND subject='dev-mattermost-connector'",
    )) as { id: string; kind: string }[];
    if (identities.length !== 1 || identities[0]!.kind !== "SERVICE")
      throw new Error("DEV_VAULT_CONFIG_MATTERMOST_IDENTITY_REQUIRED");
    const principalId = identities[0]!.id;
    const use = { workspaceId, projectId, servicePrincipalId: principalId, purpose: "CONNECTOR_WRITE" as const,
      profileRef, connectionRef, policyRef: deployment.secretResolverPolicyRef };
    const body = { secretRef: "secretref://dev/mattermost-write", use, mount: "rndml",
      path: "team-workflow-platform/workspace", field: devVaultFields.MATTERMOST,
      sharedCredential: true as const, maximumLeaseMs: 1000 };
    const mapping = { ref: { id: "dev-mattermost-vault-connector_write", version: 1,
      contentHash: pilotContentHash(body) }, ...body };
    mattermostConnector = {
      grant: {
        binding: { workspaceId, projectId, servicePrincipalId: principalId, provider: "MATTERMOST",
          ref: integrationBindingRef, profileRef, connectionRef, policyRef: deployment.secretResolverPolicyRef,
          mode: "CORPORATE", endpoint: devMattermostEndpoint().origin,
          expiresAt: network[0]!.semantic_body.validUntil,
          routes: [{ method: "POST", path: "/api/v4/posts", match: "EXACT", purpose: "CONNECTOR_WRITE" }] },
        integrationBindingRef,
        serviceIdentity: { issuer: "urn:awp:bootstrap", subject: "dev-mattermost-connector", serviceKey: "dev-mattermost-connector" },
        permissions: { CONNECTOR_WRITE: "notification.send" },
      },
      credentials: [{ credential: { authentication: "BEARER", mapping }, approvedMappingHash: pilotContentHash(mapping) }],
    };
  }
  return {
    schemaVersion: 1,
    deploymentPolicyHash: pilotContentHash(deployment),
    vault: {
      vaultOrigin: "https://vault.dev.sberdevices.ru",
      namespace: "",
      authMount: "advosd",
      role: "d-rndml",
      serviceAccountTokenFile: "/var/run/secrets/kubernetes.io/serviceaccount/token",
      deadlineMs: 5000,
      maximumResponseBytes: 65536,
    },
    connectors: [
      {
        grant: {
          binding,
          integrationBindingRef: refs.bindingRef,
          serviceIdentity: {
            issuer: "urn:awp:bootstrap",
            subject: "dev-jira-connector",
            serviceKey: "dev-jira-connector",
          },
          permissions: {
            CONNECTOR_READ: "integration.validate",
            CONNECTOR_WRITE: "work-item.create",
          },
        },
        credentials,
      },
      ...(mattermostConnector ? [mattermostConnector] : []),
    ],
  };
}
