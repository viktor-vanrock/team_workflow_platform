import type { DataSource } from "typeorm";

import {
  createPlatformDataSource,
  type OwnedMigration,
  validateMigrationRegistry,
} from "@awp/platform-persistence-typeorm";

import type { RuntimeCompositionKey, RuntimeEnvironment } from "../config/environment.ts";
import { qaJiraGitLabLocalComposition } from "../gitlab/composition.ts";
import { devMattermostEnabled } from "../mattermost/dev-mattermost-policy.ts";
import { devMmPollingEnabled } from "../mattermost/dev-mm-poll-policy.ts";
import { qaJiraGitLabMattermostLocalComposition } from "../mattermost/gitlab-composition.ts";
import { localMigrationRegistry } from "../migrations/composition.ts";
import { localEntities } from "../persistence/entity-composition.ts";
import {
  qaJiraLocalComposition,
  qaJiraMattermostLocalComposition,
  qaLocalComposition,
} from "../qa/composition.ts";
import {
  CorporateConnectorFactories,
  type CorporateConnectorFactoryOptions,
} from "./connector-factories.ts";
import { devJiraOnlyWorker, devMmCreateBindingsAllowed, qaApiWithoutProvidersDev } from "./deployment-config.ts";
import { devGitLabEnabled } from "./dev-gitlab-network.ts";
import { createPublishedDeploymentStartup } from "./published-deployment-references.ts";
import type { DeploymentStartupOptions } from "./startup.ts";

const nonLocalPersistence = new Map<
  RuntimeCompositionKey,
  Readonly<{
    entities: typeof qaJiraGitLabMattermostLocalComposition.entities;
    migrationRegistry: typeof qaJiraGitLabMattermostLocalComposition.migrationRegistry;
  }>
>([
  ["qa-jira-nonprod", qaJiraLocalComposition],
  ["qa-jira-mattermost-nonprod", qaJiraMattermostLocalComposition],
  ["qa-jira-gitlab-development", qaJiraGitLabLocalComposition],
  ["qa-jira-gitlab-test", qaJiraGitLabLocalComposition],
  ["qa-jira-gitlab-mattermost-development", qaJiraGitLabMattermostLocalComposition],
  ["qa-jira-gitlab-mattermost-test", qaJiraGitLabMattermostLocalComposition],
]);

/** One registry is shared by migrations, both processes and readiness. */
export function runtimePersistence(composition: RuntimeCompositionKey) {
  const selected =
    composition === "foundation"
      ? { entities: localEntities, migrationRegistry: localMigrationRegistry }
      : composition === "qa-local"
        ? qaLocalComposition
        : composition === "qa-jira-local"
          ? qaJiraLocalComposition
          : composition === "qa-jira-mattermost-local"
            ? qaJiraMattermostLocalComposition
            : composition === "qa-jira-gitlab-local"
              ? qaJiraGitLabLocalComposition
              : composition === "qa-jira-gitlab-mattermost-local"
                ? qaJiraGitLabMattermostLocalComposition
                : nonLocalPersistence.get(composition);
  if (!selected) throw new Error("CORPORATE_COMPOSITION_REQUIRED");
  validateMigrationRegistry(selected.migrationRegistry);
  return Object.freeze({
    entities: selected.entities,
    migrations: selected.migrationRegistry.map((value) => value.migration),
    expectedVersions: schemaVersions(selected.migrationRegistry),
  });
}

export function schemaVersions(
  registry: readonly OwnedMigration[],
): Readonly<Record<string, number>> {
  validateMigrationRegistry(registry);
  return Object.freeze(Object.fromEntries(registry.map((value) => [value.owner, value.order])));
}

export function createRuntimeDataSource(environment: RuntimeEnvironment) {
  const persistence = runtimePersistence(environment.composition);
  return createPlatformDataSource({
    url: environment.databaseUrl,
    entities: persistence.entities,
    migrations: persistence.migrations,
  });
}

export const pilotDevelopmentWorkerKeys = Object.freeze([
  "qa-jira",
  "mattermost",
  "queue.foundation",
  "artifact-retention",
  "project-onboarding-events",
  "project-onboarding-probes",
  "project-suspension-recovery",
  "gitlab.automation-trigger",
  "gitlab.webhook-reconciliation",
  "gitlab.automation-events",
]);
export const pilotNonLocalWorkerKeys = Object.freeze([
  "qa-jira",
  "mattermost",
  "queue.foundation",
  "artifact-retention",
  "project-onboarding-events",
  "project-onboarding-probes",
  "project-suspension-recovery",
  "gitlab.automation-trigger",
  "gitlab.webhook-reconciliation",
  "gitlab.automation-events",
]);

export const devJiraWorkerKeys = Object.freeze(["qa-jira", "project-onboarding-probes"]);
export const devJiraMattermostWorkerKeys = Object.freeze([
  "qa-jira",
  "mattermost",
  "project-onboarding-probes",
]);

export function devWorkerLoopKeys(
  mattermost: boolean,
  env: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  const keys = mattermost ? devJiraMattermostWorkerKeys : devJiraWorkerKeys;
  return mattermost && devMmPollingEnabled(env) ? Object.freeze([...keys, "dev-mm-poll",
    ...(env.AWP_DEV_MM_JIRA_CREATE_ENABLED === "true" ? ["dev-mm-jira-create"] : [])]) : keys;
}

export interface PilotNonLocalCompositionOptions {
  readonly component: "api" | "worker";
  readonly startup: Omit<DeploymentStartupOptions, "policy" | "component" | "references">;
  readonly connectorFactories?: CorporateConnectorFactoryOptions;
}

/** Complete non-local assembly boundary. Every external adapter and startup input is explicit.
 * The persistence model is shared with the local contour, while personas, fixture routes,
 * fixture credentials and implicit network transports are deliberately absent. */
export function createPilotNonLocalComposition(
  environment: RuntimeEnvironment,
  source: DataSource,
  options: PilotNonLocalCompositionOptions,
) {
  if (
    environment.profile !== "non-local" ||
    environment.environmentScope !== "NON_PROD" ||
    environment.externalNetworkMode !== "allowlisted" ||
    !environment.deployment ||
    environment.deployment.compositionKey !== environment.composition ||
    !source.isInitialized
  )
    throw new Error("PILOT_NON_LOCAL_COMPOSITION_REQUIRED");
  if (
    !["qa-jira-gitlab-mattermost-development", "qa-jira-gitlab-mattermost-test"].includes(
      environment.composition,
    )
  )
    throw new Error("PILOT_NON_LOCAL_FULL_COMPOSITION_REQUIRED");
  const devWorker = devJiraOnlyWorker({
    ...options.startup.policyValidation,
    component: options.component,
  });
  const devMattermost =
    devWorker &&
    environment.deployment.projectIds.length === 1 &&
    devMattermostEnabled(options.startup.policyValidation?.env ?? {}, {
      workspaceId: environment.deployment.workspaceId,
      projectId: environment.deployment.projectIds[0]!,
    }) &&
    environment.deployment.connectorBindings.some(({ provider }) => provider === "mattermost");
  const devGitLab = devWorker && environment.deployment.projectIds.length === 1 &&
    devGitLabEnabled(options.startup.policyValidation?.env ?? {}, {
      workspaceId: environment.deployment.workspaceId, projectId: environment.deployment.projectIds[0]!,
    }) && environment.deployment.connectorBindings.some(({ provider }) => provider === "gitlab");
  const devMmCreate = (devWorker || qaApiWithoutProvidersDev({
    ...options.startup.policyValidation, component: options.component,
  })) && devMmCreateBindingsAllowed(
    environment.deployment, options.startup.policyValidation?.env ?? {},
  );
  const devProviders = ["jira", ...(devMattermost ? ["mattermost"] : []), ...(devGitLab ? ["gitlab"] : [])];
  if (
    (devWorker &&
      (environment.deployment.projectIds.length !== 1 ||
        environment.deployment.connectorBindings.length !== devProviders.length + Number(devMmCreate) ||
        devProviders.some(
          (provider) =>
            environment.deployment!.connectorBindings.filter(
              (binding) => binding.provider === provider,
            ).length !== 1 + Number(provider === "jira" && devMmCreate),
        ) ||
        options.connectorFactories?.bindings.length !== devProviders.length + Number(devMmCreate))) ||
    (options.connectorFactories &&
      options.connectorFactories.network !== options.startup.network) ||
    (!qaApiWithoutProvidersDev({
      ...options.startup.policyValidation,
      component: options.component,
    }) &&
      !devWorker &&
      options.connectorFactories?.bindings.length !==
        environment.deployment.projectIds.length * 3) ||
    (!options.connectorFactories && environment.deployment.connectorBindings.length > 0)
  )
    throw new Error("PILOT_NON_LOCAL_ADAPTER_BINDING_INVALID");
  const required = new Set(
    environment.deployment.projectIds.flatMap((projectId) =>
      environment.deployment!.connectorBindings.map(
        ({ provider, ref }) => `${projectId}:${provider.toUpperCase()}${devMmCreate && provider === "jira" ?
          `:${ref.id === "qa-jira-binding" ? "0f8d6676-95bd-4fc2-bda8-bf6d9f149104" : "0f8d6676-95bd-4fc2-bda8-bf6d9f149107"}` : ""}`,
      ),
    ),
  );
  for (const { binding } of options.connectorFactories?.bindings ?? []) {
    const key = `${binding.projectId}:${binding.provider}${devMmCreate && binding.provider === "JIRA" ? `:${binding.ref.id}` : ""}`;
    if (
      binding.workspaceId !== environment.deployment.workspaceId ||
      binding.mode !== "CORPORATE" ||
      !required.delete(key) ||
      !environment.deployment.projectIds.includes(binding.projectId) ||
      environment.deployment.endpoints.find(
        (endpoint) => endpoint.purpose === binding.provider.toLowerCase(),
      )?.url !== binding.endpoint
    )
      throw new Error("PILOT_NON_LOCAL_ADAPTER_BINDING_INVALID");
  }
  if (
    required.size &&
    !qaApiWithoutProvidersDev({ ...options.startup.policyValidation, component: options.component })
  )
    throw new Error("PILOT_NON_LOCAL_ADAPTER_BINDING_INVALID");
  const connectors = new CorporateConnectorFactories(options.connectorFactories, {
    ...options.startup.policyValidation,
    component: options.component,
  });
  const deployment = createPublishedDeploymentStartup(source, {
    ...options.startup,
    policy: environment.deployment,
    component: options.component,
    policyValidation: { ...options.startup.policyValidation, component: options.component },
  });
  return Object.freeze({
    key: environment.composition,
    mode: "CORPORATE" as const,
    ...runtimePersistence(environment.composition),
    workerKeys: devWorker
      ? devWorkerLoopKeys(devMattermost, options.startup.policyValidation?.env ?? {})
      : pilotNonLocalWorkerKeys,
    externalAdapters: Object.freeze({
      identity: "corporate-oidc",
      jira: "corporate-scoped",
      gitlab: "corporate-scoped",
      mattermost: "corporate-scoped",
      secrets: "vault-scoped-leases",
      signer: "remote-versioned",
      storage: "gitlab",
      model: "published-policy",
    }),
    connectors,
    deployment,
  });
}

/** Explicit developer contour. Corporate endpoints/credentials never enable this adapter bundle. */
export function createPilotDevelopmentComposition(environment: RuntimeEnvironment) {
  if (
    environment.profile !== "local" ||
    environment.environmentScope !== "LOCAL" ||
    environment.externalNetworkMode !== "deny" ||
    environment.composition !== "qa-jira-gitlab-mattermost-local" ||
    !environment.mockHubUrl
  )
    throw new Error("PILOT_DEVELOPMENT_CONTOUR_REQUIRED");
  const url = new URL(environment.mockHubUrl);
  if (
    url.username ||
    url.password ||
    !["localhost", "127.0.0.1", "mock-hub"].includes(url.hostname) ||
    url.protocol !== "http:"
  )
    throw new Error("PILOT_DEVELOPMENT_MOCK_ENDPOINT_REQUIRED");
  return Object.freeze({
    key: environment.composition,
    mode: "DEVELOPMENT_MOCKS" as const,
    ...runtimePersistence(environment.composition),
    workerKeys: pilotDevelopmentWorkerKeys,
    externalAdapters: Object.freeze({
      identity: "fake-idp",
      jira: "mock-hub",
      gitlab: "mock-hub",
      mattermost: "mock-hub",
      secrets: "local-scoped-resolver",
      signer: "local-ed25519",
      storage: "gitlab",
      model: "deterministic-fake",
    }),
  });
}
