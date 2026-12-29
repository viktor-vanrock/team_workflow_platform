import { readFileSync } from "node:fs";

import { type ExactRevisionRef, freezePilotValue, pilotContentHash } from "@awp/platform-core";
import type { RuntimeConfigurationPublication } from "@awp/platform-persistence-typeorm";

import type { RuntimeEnvironment } from "../config/environment.ts";
import {
  devMattermostCredentialField,
  devMattermostEnabled,
} from "../mattermost/dev-mattermost-policy.ts";
import {
  type DeploymentPolicyValidationOptions,
  devConnectorCredentialOptions,
  devJiraOnlyWorker,
  devMmCreateBindingsAllowed,
  qaApiWithoutProvidersDev,
} from "../pilot/deployment-config.ts";
import { devGitLabEnabled, devGitLabEndpoint } from "../pilot/dev-gitlab-network.ts";
import type { CorporateVaultConnectorConfiguration } from "./corporate-vault-connectors.ts";

/** The file holds opaque references, public policy and Vault paths, never secret values. */
export function parseCorporateVaultConfig(
  value: unknown,
  environment: RuntimeEnvironment,
  publications: readonly RuntimeConfigurationPublication[],
  options: DeploymentPolicyValidationOptions = {},
): CorporateVaultConnectorConfiguration {
  const deny = (): never => {
    throw new Error("CORPORATE_VAULT_CONFIG_INVALID");
  };
  const object = (input: unknown): Record<string, unknown> => {
    if (!input || typeof input !== "object" || Array.isArray(input)) return deny();
    return input as Record<string, unknown>;
  };
  const input = object(value);
  const deployment = environment.deployment;
  const devMattermost =
    deployment?.projectIds.length === 1 &&
    devMattermostEnabled(options.env ?? {}, {
      workspaceId: deployment.workspaceId,
      projectId: deployment.projectIds[0]!,
    });
  const devGitLab = deployment?.projectIds.length === 1 && devGitLabEnabled(options.env ?? {}, {
    workspaceId: deployment.workspaceId, projectId: deployment.projectIds[0]!,
  });
  const devMmCreate = !!deployment && devMmCreateBindingsAllowed(deployment, options.env ?? {});
  if (
    environment.profile !== "non-local" ||
    environment.environmentScope !== "NON_PROD" ||
    !deployment ||
    input.schemaVersion !== 1 ||
    input.deploymentPolicyHash !== pilotContentHash(deployment) ||
    Object.keys(input).some(
      (key) => !["schemaVersion", "deploymentPolicyHash", "vault", "connectors"].includes(key),
    ) ||
    !Array.isArray(input.connectors) ||
    (!qaApiWithoutProvidersDev(options) &&
      !devJiraOnlyWorker(options) &&
      input.connectors.length !== deployment.projectIds.length * 3) ||
    (devJiraOnlyWorker(options) &&
      (devGitLab || devMmCreate
        ? !Array.isArray(deployment.connectorBindings) ||
          input.connectors.length !== deployment.connectorBindings.length
        : input.connectors.length !== 1 && !(devMattermost && input.connectors.length === 2)))
  )
    return deny();
  const vault = object(input.vault);
  if (
    Object.keys(vault).some(
      (key) =>
        ![
          "vaultOrigin",
          "namespace",
          "authMount",
          "role",
          "serviceAccountTokenFile",
          "deadlineMs",
          "maximumResponseBytes",
        ].includes(key),
    )
  )
    return deny();
  if (
    typeof vault.vaultOrigin !== "string" ||
    typeof vault.namespace !== "string" ||
    typeof vault.authMount !== "string" ||
    typeof vault.role !== "string" ||
    typeof vault.serviceAccountTokenFile !== "string" ||
    typeof vault.deadlineMs !== "number" ||
    typeof vault.maximumResponseBytes !== "number"
  )
    return deny();
  const vaultEndpoint = deployment.endpoints.find((value) => value.purpose === "vault");
  if (!vaultEndpoint || vault.vaultOrigin !== vaultEndpoint.allowedOrigin) return deny();
  const secretPolicy = publications.find((row) => row.kind === "SECRET_RESOLVER_POLICY");
  if (
    !secretPolicy ||
    pilotContentHash(secretPolicy.ref) !== pilotContentHash(deployment.secretResolverPolicyRef)
  )
    return deny();
  const same = (a: unknown, b: ExactRevisionRef): boolean =>
    pilotContentHash(a) === pilotContentHash(b);
  const seen = new Set<string>();
  for (const raw of input.connectors) {
    const item = object(raw);
    if (
      Object.keys(item).some((key) => !["grant", "credentials"].includes(key)) ||
      !Array.isArray(item.credentials)
    )
      return deny();
    const grant = object(item.grant),
      binding = object(grant.binding);
    const identity = object(grant.serviceIdentity),
      permissions = object(grant.permissions);
    if (
      Object.keys(grant).some(
        (key) =>
          !["binding", "integrationBindingRef", "serviceIdentity", "permissions"].includes(key),
      ) ||
      Object.keys(identity).some((key) => !["issuer", "subject", "serviceKey"].includes(key)) ||
      Object.keys(permissions).some(
        (key) => !["CONNECTOR_READ", "CONNECTOR_WRITE", "CONNECTOR_WEBHOOK"].includes(key),
      ) ||
      Object.keys(binding).some(
        (key) =>
          ![
            "workspaceId",
            "projectId",
            "servicePrincipalId",
            "provider",
            "ref",
            "profileRef",
            "connectionRef",
            "policyRef",
            "mode",
            "endpoint",
            "expiresAt",
            "gitlab",
            "routes",
          ].includes(key),
      ) ||
      binding.workspaceId !== deployment.workspaceId ||
      typeof binding.projectId !== "string" ||
      !deployment.projectIds.includes(binding.projectId) ||
      !["JIRA", "GITLAB", "MATTERMOST"].includes(String(binding.provider)) ||
      binding.mode !== "CORPORATE" ||
      !same(binding.policyRef, deployment.secretResolverPolicyRef) ||
      !same(binding.ref, grant.integrationBindingRef as ExactRevisionRef)
    )
      return deny();
    if (devMattermost && binding.provider === "MATTERMOST") {
      if (
        binding.endpoint !== "https://mm.sberdevices.ru" ||
        !Array.isArray(binding.routes) ||
        binding.routes.length !== 1 ||
        pilotContentHash(binding.routes[0]) !==
          pilotContentHash({
            method: "POST",
            path: "/api/v4/posts",
            match: "EXACT",
            purpose: "CONNECTOR_WRITE",
          }) ||
        Object.keys(permissions).join(",") !== "CONNECTOR_WRITE" ||
        item.credentials.length !== 1
      )
        return deny();
      const entry = object(item.credentials[0]);
      const credential = object(entry.credential);
      const mapping = object(credential.mapping);
      const use = object(mapping.use);
      if (
        credential.authentication !== "BEARER" ||
        mapping.mount !== "rndml" ||
        mapping.path !== "team-workflow-platform/workspace" ||
        mapping.field !== devMattermostCredentialField ||
        use.purpose !== "CONNECTOR_WRITE"
      )
        return deny();
    }
    if (binding.provider === "GITLAB" && devGitLab) {
      const expectedRoutes = devGitLabEndpoint().routes.map(({ path, match }) => ({
        method: "GET", path, match, purpose: "CONNECTOR_READ",
      }));
      if (binding.endpoint !== devGitLabEndpoint().origin ||
        pilotContentHash(binding.routes) !== pilotContentHash(expectedRoutes) ||
        pilotContentHash(binding.gitlab) !== pilotContentHash({ numericProjectId: 141564 }) ||
        Object.keys(permissions).join(",") !== "CONNECTOR_READ" || permissions.CONNECTOR_READ !== "work-item.read" ||
        item.credentials.length !== 1 || identity.issuer !== "urn:awp:bootstrap" ||
        identity.subject !== "dev-gitlab-read-connector" || identity.serviceKey !== "dev-gitlab-read-connector")
        return deny();
      const entry = object(item.credentials[0]);
      const credential = object(entry.credential);
      const mapping = object(credential.mapping);
      const use = object(mapping.use);
      if (credential.authentication !== "GITLAB_PRIVATE_TOKEN" ||
        mapping.secretRef !== "secretref://dev/gitlab-read" || mapping.mount !== "rndml" ||
        mapping.path !== "team-workflow-platform/workspace" || mapping.field !== "GITLAB_TOKEN" ||
        use.purpose !== "CONNECTOR_READ") return deny();
    }
    if (
      !Array.isArray(binding.routes) ||
      binding.routes.some((value) =>
        Object.keys(object(value)).some(
          (key) => !["method", "path", "match", "purpose"].includes(key),
        ),
      )
    )
      return deny();
    if (binding.gitlab !== undefined) {
      const gitlab = object(binding.gitlab);
      if (Object.keys(gitlab).some((key) => !["numericProjectId", "trigger"].includes(key)))
        return deny();
      if (
        gitlab.trigger !== undefined &&
        Object.keys(object(gitlab.trigger)).some(
          (key) => !["dialect", "ref", "pipelineNameInput"].includes(key),
        )
      )
        return deny();
    }
    const bindingRef = object(binding.ref);
    const jiraCreateKey = devMmCreate && binding.provider === "JIRA" ? String(bindingRef.id) : "";
    if (jiraCreateKey && !["0f8d6676-95bd-4fc2-bda8-bf6d9f149104", "0f8d6676-95bd-4fc2-bda8-bf6d9f149107"].includes(jiraCreateKey)) return deny();
    const key = `${binding.projectId}:${String(binding.provider)}${jiraCreateKey ? `:${jiraCreateKey}` : ""}`;
    if (seen.has(key)) return deny();
    seen.add(key);
    const publication = publications.find(
      (row) =>
        row.kind === "CONNECTOR_BINDING" &&
        row.document.provider === String(binding.provider).toLowerCase() &&
        (!jiraCreateKey || row.ref.id === (jiraCreateKey.endsWith("107") ? "mm-jira-create-binding" : "qa-jira-binding")),
    );
    if (jiraCreateKey) {
      const runtimeId = jiraCreateKey.endsWith("107") ? "mm-jira-create-binding" : "qa-jira-binding";
      const pin = deployment.connectorBindings.find((entry) => entry.provider === "jira" && entry.ref.id === runtimeId);
      if (!pin || !publication || !same(publication.ref, pin.ref) || bindingRef.version !== 1 ||
        object(binding.profileRef).id !== (jiraCreateKey.endsWith("107")
          ? "0f8d6676-95bd-4fc2-bda8-bf6d9f149106" : "0f8d6676-95bd-4fc2-bda8-bf6d9f149103") ||
        object(binding.profileRef).version !== 1 ||
        object(binding.connectionRef).id !== "0f8d6676-95bd-4fc2-bda8-bf6d9f149101" ||
        object(binding.connectionRef).version !== 1) return deny();
      if (binding.endpoint !== "https://tasks.sberdevices.ru" || item.credentials.length !== 2 ||
        identity.issuer !== "urn:awp:bootstrap" || identity.subject !== "dev-jira-connector" ||
        identity.serviceKey !== "dev-jira-connector" || permissions.CONNECTOR_READ !== "integration.validate" ||
        permissions.CONNECTOR_WRITE !== "work-item.create" || Object.keys(permissions).length !== 2)
        return deny();
    }
    const projects = publication?.document.projects;
    if (!Array.isArray(projects)) return deny();
    const project = projects.map(object).find((row) => row.projectId === binding.projectId);
    if (
      !project ||
      !same(project.integrationBindingRef, grant.integrationBindingRef as ExactRevisionRef) ||
      !same(project.profileRef, binding.profileRef as ExactRevisionRef) ||
      !same(project.connectionRef, binding.connectionRef as ExactRevisionRef) ||
      binding.endpoint !== project.endpoint
    )
      return deny();
    const credentialPurposes = new Set<string>();
    for (const rawCredential of item.credentials) {
      const entry = object(rawCredential),
        credential = object(entry.credential),
        mapping = object(credential.mapping),
        use = object(mapping.use);
      if (
        Object.keys(entry).some((key) => !["credential", "approvedMappingHash"].includes(key)) ||
        Object.keys(credential).some((key) => !["authentication", "mapping"].includes(key)) ||
        Object.keys(mapping).some(
          (key) =>
            ![
              "ref",
              "secretRef",
              "use",
              "mount",
              "path",
              "field",
              "secretVersion",
              "sharedCredential",
              "maximumLeaseMs",
            ].includes(key),
        ) ||
        Object.keys(use).some(
          (key) =>
            ![
              "workspaceId",
              "projectId",
              "servicePrincipalId",
              "purpose",
              "profileRef",
              "connectionRef",
              "policyRef",
            ].includes(key),
        ) ||
        typeof credential.authentication !== "string" ||
        typeof mapping.secretRef !== "string" ||
        typeof mapping.mount !== "string" ||
        typeof mapping.path !== "string" ||
        typeof mapping.field !== "string" ||
        (mapping.secretVersion === undefined
          ? !devConnectorCredentialOptions(options)
          : typeof mapping.secretVersion !== "number" ||
            !Number.isSafeInteger(mapping.secretVersion) ||
            mapping.secretVersion < 1) ||
        (mapping.sharedCredential !== undefined &&
          (mapping.sharedCredential !== true || !devConnectorCredentialOptions(options))) ||
        typeof mapping.maximumLeaseMs !== "number" ||
        typeof entry.approvedMappingHash !== "string" ||
        entry.approvedMappingHash !== pilotContentHash(mapping)
      )
        return deny();
      if (jiraCreateKey) {
        const purpose = use.purpose;
        if ((purpose !== "CONNECTOR_READ" && purpose !== "CONNECTOR_WRITE") || credentialPurposes.has(purpose) ||
          credential.authentication !== "BEARER" || mapping.mount !== "rndml" ||
          mapping.path !== "team-workflow-platform/workspace" || mapping.field !== "JIRA_TOKEN" ||
          mapping.secretRef !== (purpose === "CONNECTOR_READ" ? "secretref://dev/jira" : "secretref://dev/jira-write") ||
          mapping.sharedCredential !== true || use.workspaceId !== binding.workspaceId || use.projectId !== binding.projectId ||
          use.servicePrincipalId !== binding.servicePrincipalId || !same(use.profileRef, binding.profileRef as ExactRevisionRef) ||
          !same(use.connectionRef, binding.connectionRef as ExactRevisionRef) ||
          !same(use.policyRef, deployment.secretResolverPolicyRef)) return deny();
        credentialPurposes.add(purpose);
      }
    }
  }
  if (qaApiWithoutProvidersDev(options) || devJiraOnlyWorker(options)) {
    const expected = new Set<string>();
    for (const publication of publications) {
      if (publication.kind !== "CONNECTOR_BINDING") continue;
      const provider = String(publication.document.provider).toUpperCase();
      if (!["JIRA", "GITLAB", "MATTERMOST"].includes(provider)) return deny();
      const projects = publication.document.projects;
      if (!Array.isArray(projects)) return deny();
      for (const raw of projects) {
        const project = object(raw);
        if (
          typeof project.projectId !== "string" ||
          !deployment.projectIds.includes(project.projectId)
        )
          return deny();
        const mmJira = devMmCreate && provider === "JIRA";
        const publishedBinding = mmJira ? object(project.integrationBindingRef) : null;
        if (mmJira && (!publishedBinding || !["0f8d6676-95bd-4fc2-bda8-bf6d9f149104",
          "0f8d6676-95bd-4fc2-bda8-bf6d9f149107"].includes(String(publishedBinding.id)))) return deny();
        const key = `${project.projectId}:${provider}${publishedBinding ? `:${String(publishedBinding.id)}` : ""}`;
        if (expected.has(key)) return deny();
        expected.add(key);
      }
    }
    if (expected.size !== seen.size || [...expected].some((key) => !seen.has(key))) return deny();
  }
  return freezePilotValue(
    structuredClone({
      policyRef: deployment.secretResolverPolicyRef,
      vault,
      connectors: input.connectors,
    }),
  ) as unknown as CorporateVaultConnectorConfiguration;
}

export function loadCorporateVaultConfig(
  environment: RuntimeEnvironment,
  publications: readonly RuntimeConfigurationPublication[],
  env: NodeJS.ProcessEnv = process.env,
  options: DeploymentPolicyValidationOptions = {},
): CorporateVaultConnectorConfiguration {
  const path = env.AWP_CORPORATE_VAULT_CONFIG_PATH;
  if (!path) throw new Error("CORPORATE_VAULT_CONFIG_REQUIRED");
  try {
    const bytes = readFileSync(path);
    if (!bytes.length || bytes.length > 1_000_000) throw new Error();
    return parseCorporateVaultConfig(
      JSON.parse(bytes.toString("utf8")),
      environment,
      publications,
      options,
    );
  } catch {
    throw new Error("CORPORATE_VAULT_CONFIG_INVALID");
  }
}

export function loadOptionalDevApiCorporateVaultConfig(
  environment: RuntimeEnvironment,
  publications: readonly RuntimeConfigurationPublication[],
  env: NodeJS.ProcessEnv,
  options: DeploymentPolicyValidationOptions,
): CorporateVaultConnectorConfiguration | undefined {
  if (!qaApiWithoutProvidersDev(options))
    return loadCorporateVaultConfig(environment, publications, env, options);
  const path = env.AWP_CORPORATE_VAULT_CONFIG_PATH;
  let absent = !path;
  if (path) {
    try {
      const value = readFileSync(path, "utf8").trim();
      absent = !value || value === "<no value>";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        throw new Error("CORPORATE_VAULT_CONFIG_INVALID");
      absent = true;
    }
  }
  if (!absent) return loadCorporateVaultConfig(environment, publications, env, options);
  if (publications.some((publication) => publication.kind === "CONNECTOR_BINDING"))
    throw new Error("CORPORATE_VAULT_CONFIG_REQUIRED");
  return undefined;
}
