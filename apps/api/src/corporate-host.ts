import { readFileSync } from "node:fs";

import type { NestExpressApplication } from "@nestjs/platform-express";

import { pilotContentHash, samePilotRef } from "@awp/platform-core";
import {
  startTelemetry,
  type TelemetryPolicy,
  type TelemetryRuntime,
} from "@awp/platform-runtime-nest";
import {
  buildDevQaConfigs,
  CorporateProviderNotConfiguredError,
  createCorporateSigningAuthority,
  createCorporateSigningVaultClient,
  createCorporateVaultConnectorFactories,
  createWorkspaceInstallationDataSource,
  devGitLabEnabled,
  devQaProjectId,
  devQaServiceIdentity,
  devQaWorkspaceId,
  DurablePilotEvidenceImport,
  generateDevCorporateVaultConfig,
  GitLabPilotReportStore,
  loadDevQaDeployment,
  loadDevQaPublishedPins,
  loadEnvironment,
  loadOptionalDevApiCorporateVaultConfig,
  loadWorkspaceInstallationConfig,
  type OutboundNetworkPolicy,
  parseCorporateVaultConfig,
  PilotReadinessQuery,
  PinnedNetworkTransport,
  prepareDevQaDatabase,
  PublishedDeploymentReferences,
  PublishedPilotFence,
  PublishedPilotReportPolicy,
  qaApiWithoutProvidersDev,
  SignedPilotReportVerifier,
  VerifiedPilotGateEvidence,
  workspaceIdentityPolicyDocument,
  workspaceInstallationSessions,
} from "@awp/runtime-composition";

import { bootstrapCorporateQaApplication } from "./corporate-main.ts";
import type { CorporateQaStartupContext } from "./corporate-qa-startup-context.ts";
import {
  reportCorporateStartupFailure,
  reportVaultFilesAtStartup,
} from "./corporate-startup-diagnostics.ts";
import { assertDevJiraBinding } from "./dev-jira-binding.ts";
import {
  loadCorporateAgentConfig,
  parseCorporateAgentConfig,
} from "./extensions/corporate-agent-config.ts";
import { createCorporateAgentGrantAuthority } from "./extensions/corporate-agent-grant-authority.ts";
import { createCorporateCommandAdmissionAuthority } from "./extensions/corporate-command-admission.ts";
import {
  loadCorporateQaHostConfig,
  parseCorporateQaHostConfig,
} from "./extensions/corporate-qa-config.ts";
import { createCorporateReportLocators } from "./extensions/corporate-report-locators.ts";
import { createCorporateStartupComposition } from "./extensions/corporate-startup-composition.ts";
import {
  createCorporateTelemetryTransport,
  disableDevTelemetryExport,
} from "./extensions/corporate-telemetry-transport.ts";
import { createDevGitLabClient } from "./extensions/dev-gitlab-client.ts";
import { createCorporateEvidenceCrypto } from "./extensions/onboarding/corporate-evidence-crypto.ts";
import {
  hasCorporateSigningHostConfig,
  loadCorporateSigningHostConfig,
} from "./extensions/onboarding/corporate-signing-config.ts";
import { EvidenceHttpError } from "./extensions/onboarding/evidence.application.ts";
import { FileAccountInventory } from "./extensions/onboarding/resources.application.ts";

/** Own the source and corporate session lifecycle; fail closed on incomplete configuration. */
export async function startCorporateQaHost(): Promise<NestExpressApplication> {
  reportVaultFilesAtStartup();
  let stage = "ENVIRONMENT";
  let source: ReturnType<typeof createWorkspaceInstallationDataSource> | undefined;
  let telemetry: TelemetryRuntime | undefined;
  try {
    const policyValidation = { component: "api" as const, env: process.env };
    const devDatabase = qaApiWithoutProvidersDev(policyValidation);
    const prepared = devDatabase ? prepareDevQaDatabase(process.env) : undefined;
    let environment;
    if (prepared) {
      source = prepared.source;
      stage = "DATABASE_CONNECT";
      await source.initialize();
      stage = "DEPLOYMENT";
      const deployment = await loadDevQaDeployment(
        source,
        {
          workspaceId: devQaWorkspaceId,
          projectId: devQaProjectId,
        },
        process.env.AWP_RUNTIME_IMAGE_DIGEST ?? "",
        process.env,
      );
      environment = loadEnvironment(
        { ...process.env, AWP_DEPLOYMENT_CONFIG: JSON.stringify(deployment) },
        policyValidation,
      );
      prepared.assertUnchanged(process.env);
    } else {
      environment = loadEnvironment(process.env, policyValidation);
    }
    if (
      environment.profile !== "non-local" ||
      environment.environmentScope !== "NON_PROD" ||
      !environment.deployment
    )
      throw new Error("CORPORATE_QA_HOST_PROFILE_DENIED");
    stage = "WORKSPACE_CONFIG";
    const config = loadWorkspaceInstallationConfig();
    if (
      config.tokens.issuer !== environment.identityIssuer ||
      config.tokens.audience !== environment.identityAudience ||
      (devDatabase &&
        pilotContentHash(workspaceIdentityPolicyDocument(config)) !==
          config.session.policyRef.contentHash) ||
      !samePilotRef(config.session.policyRef, environment.deployment.identityPolicyRef) ||
      config.session.browserOrigin !==
        environment.deployment.endpoints.find((item) => item.purpose === "browser")?.url ||
      config.session.callbackUrl !==
        environment.deployment.endpoints.find((item) => item.purpose === "callback")?.url
    )
      throw new Error("CORPORATE_QA_IDENTITY_CONFIGURATION_MISMATCH");
    stage = "DATABASE_CONFIG";
    if (!source) {
      source = createWorkspaceInstallationDataSource();
      stage = "DATABASE_CONNECT";
      await source.initialize();
    }
    if (
      devDatabase &&
      !(
        process.env.AWP_ENVIRONMENT === "NON_PROD" &&
        process.env.AWP_SUPERADMIN_ENVIRONMENT === "dev"
      )
    ) {
      const bindings = (await source.query(
        "SELECT h.id FROM project_integration_binding_headers h WHERE h.workspace_id=$1 AND h.project_id=$2 AND (h.current_published_version IS NOT NULL OR EXISTS (SELECT 1 FROM project_integration_binding_revisions r WHERE r.workspace_id=h.workspace_id AND r.project_id=h.project_id AND r.header_id=h.id AND r.status='PUBLISHED')) LIMIT 1",
        [devQaWorkspaceId, devQaProjectId],
      )) as { id: string }[];
      if (bindings.length || environment.deployment.connectorBindings.length)
        throw new Error("CORPORATE_QA_DEV_BINDING_UNSUPPORTED");
    }
    stage = "SESSION_CONFIG";
    const { sessions } = workspaceInstallationSessions(source, config);
    const timeoutMs = 5000;
    stage = "PUBLISHED_POLICIES";
    const approved = await new PublishedDeploymentReferences(
      source,
      environment.deployment,
      timeoutMs,
      policyValidation,
    ).load(environment.deployment, AbortSignal.timeout(timeoutMs));
    if (
      process.env.AWP_ENVIRONMENT === "NON_PROD" &&
      process.env.AWP_SUPERADMIN_ENVIRONMENT === "dev"
    )
      await assertDevJiraBinding(
        source,
        environment.deployment,
        approved.publications,
        process.env,
      );
    const networkPublication = approved.publications.find(
      (value) => value.kind === "NETWORK_POLICY",
    );
    if (!networkPublication) throw new Error("CORPORATE_QA_NETWORK_POLICY_REQUIRED");
    const networkPolicy = {
      ...networkPublication.document,
      ref: networkPublication.ref,
    } as unknown as OutboundNetworkPolicy;
    stage = "NETWORK_POLICY";
    const ca = process.env.AWP_CORPORATE_CA_PATH
      ? readFileSync(process.env.AWP_CORPORATE_CA_PATH, "utf8")
      : undefined;
    const network = new PinnedNetworkTransport(networkPolicy, ca ? { tls: { ca } } : {});
    stage = "VAULT_CONFIG";
    const vaultConfig =
      devDatabase &&
      process.env.AWP_ENVIRONMENT === "NON_PROD" &&
      process.env.AWP_SUPERADMIN_ENVIRONMENT === "dev" &&
      environment.deployment.connectorBindings.length
        ? parseCorporateVaultConfig(
            await generateDevCorporateVaultConfig(source, environment.deployment, process.env),
            environment,
            approved.publications,
            policyValidation,
          )
        : loadOptionalDevApiCorporateVaultConfig(
            environment,
            approved.publications,
            process.env,
            policyValidation,
          );
    stage = "CONNECTOR_FACTORIES";
    const connectorFactories = vaultConfig
      ? createCorporateVaultConnectorFactories(
          source,
          network,
          vaultConfig,
          undefined,
          policyValidation,
        )
      : undefined;
    stage = "SIGNING_CONFIG";
    let evidenceCrypto: ReturnType<typeof createCorporateEvidenceCrypto>;
    const signingConfigured = hasCorporateSigningHostConfig(process.env, policyValidation);
    if (signingConfigured) {
      if (!vaultConfig || !connectorFactories) throw new Error("CORPORATE_VAULT_CONFIG_REQUIRED");
      const signingConfig = loadCorporateSigningHostConfig(environment, approved.publications);
      const signingGrants = signingConfig.projects.map((entry) => entry.grant);
      stage = "SIGNING_CLIENT";
      const signingClient = createCorporateSigningVaultClient({
        source,
        network,
        vaultOrigin: vaultConfig.vault.vaultOrigin,
        namespace: vaultConfig.vault.namespace,
        deadlineMs: vaultConfig.vault.deadlineMs,
        maximumResponseBytes: vaultConfig.vault.maximumResponseBytes,
        credentials: connectorFactories.workloadCredentials,
        policyRef: environment.deployment.signingPolicyRef,
        configurations: signingGrants.map((grant) => grant.configuration),
      });
      evidenceCrypto = createCorporateEvidenceCrypto({
        source: signingClient,
        publicKeyHistoryDirectory: signingConfig.publicKeyHistoryDirectory,
        signingPolicyRef: environment.deployment.signingPolicyRef,
        projects: signingConfig.projects.map((entry) => ({
          signing: entry.grant.configuration,
          redactionPolicyRef: entry.redactionPolicyRef,
          exportPolicyRef: entry.exportPolicyRef,
          trustedPublicKeys: entry.trustedPublicKeys,
        })),
        authorize: createCorporateSigningAuthority(
          source,
          environment.deployment.signingPolicyRef,
          signingGrants,
        ),
      });
    } else {
      evidenceCrypto = () => {
        throw new EvidenceHttpError(503, "EVIDENCE_SIGNER_NOT_CONFIGURED");
      };
    }
    stage = "STARTUP_COMPOSITION";
    const composition = createCorporateStartupComposition({
      environment,
      network,
      ...(connectorFactories ? { connectors: connectorFactories } : {}),
      imageDigest: process.env.AWP_RUNTIME_IMAGE_DIGEST ?? "",
      policyValidation,
    });
    stage = "REPORT_LOCATORS";
    const reportLocatorPath = process.env.AWP_CORPORATE_REPORT_LOCATORS_PATH;
    if (!reportLocatorPath) throw new Error("CORPORATE_REPORT_LOCATORS_INVALID");
    const reportLocators =
      vaultConfig && connectorFactories
        ? createCorporateReportLocators({
            source,
            environment,
            connectors: vaultConfig,
            factories: connectorFactories.factories,
            path: reportLocatorPath,
          })
        : {
            report: async () => {
              throw new CorporateProviderNotConfiguredError("GITLAB");
            },
            prerequisite: async () => {
              throw new CorporateProviderNotConfiguredError("GITLAB");
            },
            client: async () => {
              throw new CorporateProviderNotConfiguredError("GITLAB");
            },
          };
    stage = "REPORT_POLICY";
    const reportPolicyPath = process.env.AWP_CORPORATE_REPORT_POLICY_PATH;
    if (!reportPolicyPath) throw new Error("PILOT_REPORT_POLICY_CONFIGURATION_INVALID");
    const reportPolicies = new PublishedPilotReportPolicy(
      source,
      environment.deployment.inputPackageRef,
      reportPolicyPath,
    );
    stage = "AGENT_CONFIG";
    let generatedConfigs: ReturnType<typeof buildDevQaConfigs> | undefined;
    if (devDatabase) {
      const agents = (await source.query(
        "SELECT id,kind FROM identities WHERE issuer=$1 AND subject=$2 LIMIT 2",
        [devQaServiceIdentity.issuer, devQaServiceIdentity.subject],
      )) as { id: string; kind: string }[];
      if (agents.length !== 1 || agents[0]?.kind !== "SERVICE")
        throw new Error("CORPORATE_QA_DEV_SERVICE_IDENTITY_INVALID");
      generatedConfigs = buildDevQaConfigs(
        environment.deployment,
        agents[0].id,
        process.env,
        environment.deployment.connectorBindings.length
          ? await loadDevQaPublishedPins(source, environment.deployment, process.env)
          : undefined,
      );
    }
    const agentConfig = generatedConfigs
      ? parseCorporateAgentConfig(generatedConfigs.agentConfig, environment)
      : loadCorporateAgentConfig(environment);
    const agentAuthority = createCorporateAgentGrantAuthority(source, agentConfig);
    const verifier = new SignedPilotReportVerifier(
      new GitLabPilotReportStore(reportLocators),
      reportPolicies,
    );
    const references = new PublishedDeploymentReferences(
      source,
      environment.deployment,
      timeoutMs,
      policyValidation,
    );
    const api = {
      evidenceImport: new DurablePilotEvidenceImport(source, verifier),
      readinessQuery: new PilotReadinessQuery(
        source,
        references,
        new VerifiedPilotGateEvidence(verifier),
      ),
      onboarding: {
        sessions,
        accountInventory: new FileAccountInventory(process.env.AWP_QA_ACCOUNT_INVENTORY_FILE),
        evidenceCrypto,
      },
    };
    stage = "TELEMETRY_CONFIG";
    const telemetryPublication = approved.publications.find(
      (value) => value.kind === "TELEMETRY_POLICY",
    );
    const telemetryEndpoint = environment.deployment.endpoints.find(
      (value) => value.purpose === "telemetry",
    );
    const telemetryDisabled = disableDevTelemetryExport(process.env);
    if (
      !telemetryPublication ||
      (!telemetryEndpoint &&
        !(telemetryDisabled && telemetryPublication.document.export === "DISABLED_DEV")) ||
      !samePilotRef(telemetryPublication.ref, environment.deployment.telemetryPolicyRef) ||
      pilotContentHash(telemetryPublication.document) !== telemetryPublication.ref.contentHash
    )
      throw new Error("CORPORATE_TELEMETRY_POLICY_REQUIRED");
    const telemetryPolicy = {
      ...telemetryPublication.document,
      component: "api",
    } as unknown as TelemetryPolicy;
    if (
      telemetryPolicy.mode !== "CORPORATE" ||
      (telemetryEndpoint && telemetryPolicy.collectorOrigin !== telemetryEndpoint.allowedOrigin)
    )
      throw new Error("CORPORATE_TELEMETRY_POLICY_INVALID");
    if (telemetryDisabled) {
      telemetry = {
        health: () => ({ ready: false, reasonCode: "TELEMETRY_NOT_OBSERVED" }),
        flush: async () => {},
        shutdown: async () => {},
      };
    } else {
      const telemetryTransport = createCorporateTelemetryTransport(network);
      stage = "TELEMETRY_START";
      const underlyingTelemetry = await startTelemetry(telemetryPolicy, {
        ...telemetryTransport,
        agentOptions: {
          ...telemetryTransport.agentOptions,
          ...network.agentOptionsForOrigin(telemetryPolicy.collectorOrigin),
          ...(telemetryTransport.agentOptions?.cert
            ? { cert: telemetryTransport.agentOptions.cert }
            : {}),
          ...(telemetryTransport.agentOptions?.key
            ? { key: telemetryTransport.agentOptions.key }
            : {}),
          ...(telemetryTransport.agentOptions?.passphrase
            ? { passphrase: telemetryTransport.agentOptions.passphrase }
            : {}),
        },
        authorizeExport: async (url, signal) =>
          (await network.authorizeEndpoint(url, "POST", signal)) &&
          (await telemetryTransport.authorizeExport(url, signal)),
      });
      let shutdown: Promise<void> | undefined;
      telemetry = {
        health: () => underlyingTelemetry.health(),
        flush: async () => await underlyingTelemetry.flush(),
        shutdown: async () => await (shutdown ??= underlyingTelemetry.shutdown()),
      };
    }
    stage = "QA_CONFIG";
    const startupContext: CorporateQaStartupContext = {
      browserOrigin: config.session.browserOrigin,
      environment,
      qaConfig: generatedConfigs
        ? parseCorporateQaHostConfig(generatedConfigs.qaConfig, environment, policyValidation)
        : loadCorporateQaHostConfig(environment, process.env, policyValidation),
      agentConfig,
      ...(connectorFactories &&
      devGitLabEnabled(process.env, { workspaceId: devQaWorkspaceId, projectId: devQaProjectId }) &&
      environment.deployment.connectorBindings.some((entry) => entry.provider === "gitlab")
        ? {
            devGitLabSearch: createDevGitLabClient(
              process.env,
              { workspaceId: devQaWorkspaceId, projectId: devQaProjectId },
              connectorFactories,
            ),
          }
        : {}),
    };
    const qaSource = source;
    const providers = Object.fromEntries(
      (["jira", "mattermost", "gitlab"] as const).map((provider) => {
        const count =
          vaultConfig?.connectors.filter(
            ({ grant }) => grant.binding.provider.toLowerCase() === provider,
          ).length ?? 0;
        return [
          provider,
          count === 0
            ? "NOT_CONFIGURED"
            : count === environment.deployment!.projectIds.length
              ? "CONFIGURED"
              : "PARTIALLY_CONFIGURED",
        ];
      }),
    );
    const signing = signingConfigured ? "CONFIGURED" : "NOT_CONFIGURED";
    const app = await bootstrapCorporateQaApplication(
      telemetry,
      { source, composition, api, devProviderStatus: { ...providers, signing } },
      (_connectors, deployment) => {
        const fences = new PublishedPilotFence(
          qaSource,
          environment.deployment!.workspaceId,
          environment.deployment!.projectIds,
          "qa.request.confirm",
          { component: "api", env: process.env },
        );
        const sessionFences = new PublishedPilotFence(
          qaSource,
          environment.deployment!.workspaceId,
          environment.deployment!.projectIds,
          "queue.work-admit",
        );
        return {
          agentAuthority,
          commandAdmission: createCorporateCommandAdmissionAuthority(qaSource, fences, deployment),
          sessionAdmission: createCorporateCommandAdmissionAuthority(
            qaSource,
            sessionFences,
            deployment,
          ),
        };
      },
      (nextStage) => {
        stage = nextStage;
      },
      startupContext,
    );
    if (
      process.env.AWP_QA_WITHOUT_PROVIDERS_DEV === "true" &&
      process.env.AWP_SUPERADMIN_ENVIRONMENT === "dev"
    )
      console.log(
        `AWP_QA_WITHOUT_PROVIDERS_DEV active, providers: jira=${providers.jira}, mattermost=${providers.mattermost}, gitlab=${providers.gitlab}, signing=${signing}`,
      );
    if (
      process.env.AWP_ENVIRONMENT === "NON_PROD" &&
      process.env.AWP_SUPERADMIN_ENVIRONMENT === "dev"
    )
      console.log(
        `providers: mattermost=${providers.mattermost === "NOT_CONFIGURED" ? "NOT_CONFIGURED" : "CONFIGURED"}`,
      );
    if (telemetryDisabled) console.log("telemetry=DISABLED_DEV");
    if (devDatabase)
      console.log(
        `source=DB digest=${environment.deployment.imageDigest} deploymentId=${environment.deployment.deploymentId} version=${environment.deployment.version}`,
      );
    return app;
  } catch (error) {
    reportCorporateStartupFailure(stage, error);
    try {
      await telemetry?.shutdown();
    } finally {
      if (source?.isInitialized) await source.destroy();
    }
    throw error;
  }
}
