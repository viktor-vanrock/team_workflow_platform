import { readFileSync } from "node:fs";

import {
  startTelemetry,
  type TelemetryPolicy,
  type TelemetryRuntime,
} from "@awp/platform-runtime-nest";
import {
  assertDevJiraBinding,
  closeDispatcherOnlyWorkerContribution,
  closeWorkerLoopContribution,
  CorporateWorkerCommandContext,
  createCorporateJiraAuthoritativeReadHandler,
  createCorporateStartupComposition,
  createCorporateTelemetryTransport,
  createCorporateVaultConnectorFactories,
  createDevMmAssignWorker,
  createDevMmCreateWorker,
  createDevMmLabelledSearchHttp,
  createDevMmPollRuntime,
  createStoredPilotCommandEffectGuard,
  createWorkerPilotTransactionalAdmission,
  createWorkspaceInstallationDataSource,
  devJiraOnlyWorker,
  devMmPollingEnabled,
  devQaProjectId,
  devQaWorkspaceId,
  generateDevCorporateVaultConfig,
  loadCorporateVaultConfig,
  loadDevMmJiraCreateRefs,
  loadDevQaDeployment,
  loadEnvironment,
  logDevMmPollLoop,
  type OutboundNetworkPolicy,
  parseCorporateVaultConfig,
  PilotCommandEffectGuard,
  pilotContentHash,
  PilotEffectGuard,
  PinnedNetworkTransport,
  prepareDevQaDatabase,
  PublishedDeploymentReferences,
  PublishedPilotFence,
  runDevMmDmProbe,
  samePilotRef,
  TypeOrmProjectEffectGuard,
} from "@awp/runtime-composition";

import {
  type CorporateWorkerPorts,
  createCorporateWorkerContributions,
} from "./corporate-contributions.ts";
import { startCorporateWorkerHostStandard } from "./corporate-host-standard.ts";
import { devMmExistingJiraGrants } from "./dev-mm-existing-jira-grants.ts";
import { bootstrapWorker } from "./main.ts";

/** Real provider ports must be supplied by the trusted host; absent ports never start a worker. */
export async function startCorporateWorkerHost(ports: CorporateWorkerPorts = {}) {
  const policyValidation = { component: "worker" as const, env: process.env };
  if (!devJiraOnlyWorker(policyValidation)) return await startCorporateWorkerHostStandard(ports);
  let step = "database_connect";
  const markStep = (value: string) => {
    step = value;
    console.log(`worker.startup.step=${value}`);
  };
  try {
    return await startCorporateDevWorkerHost(ports, markStep);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const codes: Record<string, string> = {
      DEV_PILOT_FENCE_SCOPE_DENIED: "CORPORATE_WORKER_DEV_FENCE_SCOPE_DENIED",
      DEV_PILOT_FENCE_RUNTIME_DENIED: "CORPORATE_WORKER_DEV_FENCE_RUNTIME_DENIED",
      DEV_PILOT_FENCE_DEPLOYMENT_DENIED: "CORPORATE_WORKER_DEV_FENCE_DEPLOYMENT_DENIED",
      DEV_PILOT_FENCE_COHORT_NOT_FOUND: "CORPORATE_WORKER_DEV_FENCE_COHORT_NOT_FOUND",
      DEV_PILOT_FENCE_COHORT_PROOF_INVALID: "CORPORATE_WORKER_DEV_FENCE_COHORT_PROOF_INVALID",
      DEV_PILOT_FENCE_COHORT_EXPIRED: "CORPORATE_WORKER_DEV_FENCE_COHORT_EXPIRED",
      DEV_PILOT_FENCE_COHORT_CONTENT_MISMATCH: "CORPORATE_WORKER_DEV_FENCE_COHORT_CONTENT_MISMATCH",
      DEV_PILOT_FENCE_ONBOARDING_NOT_ACTIVE: "CORPORATE_WORKER_DEV_FENCE_ONBOARDING_NOT_ACTIVE",
      DEV_PILOT_FENCE_ONBOARDING_PIN_MISMATCH: "CORPORATE_WORKER_DEV_FENCE_ONBOARDING_PIN_MISMATCH",
      DEV_PILOT_FENCE_MEMBER_DENIED: "CORPORATE_WORKER_DEV_FENCE_MEMBER_DENIED",
      DEV_PILOT_FENCE_MULTIPLE_HEADS: "CORPORATE_WORKER_DEV_FENCE_MULTIPLE_HEADS",
      DEV_PILOT_FENCE_PROOF_INVALID: "CORPORATE_WORKER_DEV_FENCE_PROOF_INVALID",
      DEV_PILOT_FENCE_STALE_DEPLOYMENT_REF: "CORPORATE_WORKER_DEV_FENCE_STALE_DEPLOYMENT_REF",
      DEV_PILOT_FENCE_STALE_COHORT_REF: "CORPORATE_WORKER_DEV_FENCE_STALE_COHORT_REF",
      DEV_PILOT_FENCE_CONTENT_MISMATCH: "CORPORATE_WORKER_DEV_FENCE_CONTENT_MISMATCH",
      DEV_PILOT_FENCE_SERVICE_DENIED: "CORPORATE_WORKER_DEV_FENCE_SERVICE_DENIED",
      DEPLOYMENT_INPUT_UNAVAILABLE: "CORPORATE_WORKER_DEV_REVISION_UNAVAILABLE",
      CORPORATE_QA_DEPLOYMENT_NOT_FOUND: "CORPORATE_WORKER_DEV_DEPLOYMENT_NOT_FOUND",
      CORPORATE_QA_DEPLOYMENT_AMBIGUOUS: "CORPORATE_WORKER_DEV_DEPLOYMENT_AMBIGUOUS",
      CORPORATE_QA_DEPLOYMENT_HASH_MISMATCH: "CORPORATE_WORKER_DEV_DEPLOYMENT_INVALID",
      CORPORATE_QA_DEPLOYMENT_SCOPE_MISMATCH: "CORPORATE_WORKER_DEV_DEPLOYMENT_INVALID",
      CORPORATE_QA_DEV_JIRA_BINDING_INVALID: "CORPORATE_WORKER_DEV_JIRA_BINDING_INVALID",
      CORPORATE_QA_DEV_JIRA_REFS_INVALID: "CORPORATE_WORKER_DEV_JIRA_BINDING_INVALID",
      DEV_MM_CREATE_REFS_INVALID: "CORPORATE_WORKER_DEV_MM_CREATE_REFS_INVALID",
      DEV_MM_CREATE_PUBLICATION_INVALID: "CORPORATE_WORKER_DEV_MM_CREATE_PUBLICATION_INVALID",
      DEV_MM_JIRA_CREATE_TARGET_INVALID: "CORPORATE_WORKER_DEV_MM_CREATE_TARGET_INVALID",
      CORPORATE_VAULT_CONFIG_INVALID: "CORPORATE_WORKER_DEV_VAULT_CONFIG_INVALID",
      DEV_MM_EXISTING_JIRA_GRANTS_INVALID: "CORPORATE_WORKER_DEV_MM_JIRA_GRANTS_INVALID",
      DEV_MM_CREATE_POLL_REQUIRED: "CORPORATE_WORKER_DEV_MM_CREATE_POLL_REQUIRED",
      DEV_MM_CREATE_RUNTIME_CONFIG_INVALID: "CORPORATE_WORKER_DEV_MM_CREATE_RUNTIME_CONFIG_INVALID",
      CORPORATE_QA_IMAGE_DIGEST_INVALID: "CORPORATE_WORKER_DEV_DIGEST_INVALID",
      CORPORATE_QA_DATABASE_MODE_DENIED: "CORPORATE_WORKER_DEV_DATABASE_INVALID",
      CORPORATE_QA_DATABASE_URL_MISMATCH: "CORPORATE_WORKER_DEV_DATABASE_INVALID",
    };
    const code = codes[message] ?? "CORPORATE_WORKER_DEV_STARTUP_FAILED";
    const errorClass =
      error instanceof Error &&
      [
        "Error",
        "TypeError",
        "RangeError",
        "AggregateError",
        "QueryFailedError",
        "DatabaseError",
      ].includes(error.constructor.name)
        ? error.constructor.name
        : "UnknownError";
    console.error(
      code === "CORPORATE_WORKER_DEV_STARTUP_FAILED"
        ? `${code} step=${step} errorClass=${errorClass}`
        : code,
    );
    throw new Error(code);
  }
}

async function startCorporateDevWorkerHost(
  ports: CorporateWorkerPorts,
  markStep: (step: string) => void,
) {
  const policyValidation = { component: "worker" as const, env: process.env };
  const devMode = true;
  markStep("database_connect");
  const prepared = devMode ? prepareDevQaDatabase(process.env, "worker") : undefined;
  const source = prepared?.source ?? createWorkspaceInstallationDataSource();
  let telemetry: TelemetryRuntime | undefined;
  try {
    let environment;
    let approved;
    if (prepared) {
      await source.initialize();
      markStep("deployment");
      const deployment = await loadDevQaDeployment(
        source,
        { workspaceId: devQaWorkspaceId, projectId: devQaProjectId },
        process.env.AWP_RUNTIME_IMAGE_DIGEST ?? "",
        process.env,
        "worker",
      );
      approved = await new PublishedDeploymentReferences(
        source,
        deployment,
        5000,
        policyValidation,
      ).load(deployment, AbortSignal.timeout(5000));
      markStep("binding");
      await assertDevJiraBinding(source, deployment, approved.publications, process.env);
      const identity = approved.publications.find((item) => item.kind === "IDENTITY_POLICY");
      const tokens = identity?.document.tokens as
        { issuer?: unknown; audience?: unknown } | undefined;
      if (typeof tokens?.issuer !== "string" || typeof tokens.audience !== "string")
        throw new Error("CORPORATE_WORKER_DEV_IDENTITY_INVALID");
      environment = loadEnvironment(
        {
          ...process.env,
          AWP_IDENTITY_ISSUER: tokens.issuer,
          AWP_IDENTITY_AUDIENCE: tokens.audience,
          AWP_DEPLOYMENT_CONFIG: JSON.stringify(deployment),
        },
        { component: "worker" },
      );
      prepared.assertUnchanged(process.env);
    } else {
      environment = loadEnvironment();
      await source.initialize();
      if (!environment.deployment) throw new Error("CORPORATE_WORKER_HOST_CONFIGURATION_REQUIRED");
      approved = await new PublishedDeploymentReferences(source, environment.deployment, 5000).load(
        environment.deployment,
        AbortSignal.timeout(5000),
      );
    }
    const deploymentPolicy = environment.deployment;
    if (
      environment.profile !== "non-local" ||
      environment.environmentScope !== "NON_PROD" ||
      !deploymentPolicy ||
      !deploymentPolicy.workspaceId ||
      !deploymentPolicy.projectIds?.length ||
      (ports.gitlabEventPublisher !== undefined &&
        typeof ports.gitlabEventPublisher.publish !== "function")
    )
      throw new Error("CORPORATE_WORKER_HOST_CONFIGURATION_REQUIRED");
    const publication = approved.publications.find((item) => item.kind === "NETWORK_POLICY");
    if (!publication) throw new Error("CORPORATE_WORKER_NETWORK_POLICY_REQUIRED");
    const policy = {
      ...publication.document,
      ref: publication.ref,
    } as unknown as OutboundNetworkPolicy;
    const ca = process.env.AWP_CORPORATE_CA_PATH
      ? readFileSync(process.env.AWP_CORPORATE_CA_PATH, "utf8")
      : undefined;
    const network = new PinnedNetworkTransport(policy, ca ? { tls: { ca } } : {});
    markStep("vault_config");
    const vaultConfig = devMode
      ? parseCorporateVaultConfig(
          await generateDevCorporateVaultConfig(source, deploymentPolicy, process.env, "worker"),
          environment,
          approved.publications,
          policyValidation,
        )
      : loadCorporateVaultConfig(environment, approved.publications, process.env, policyValidation);
    const existingGrants = devMmExistingJiraGrants({
      grants: vaultConfig.connectors.map(({ grant }) => grant), deployment: deploymentPolicy, env: process.env,
    });
    let liveGuard: PilotCommandEffectGuard | undefined;
    class DeferredGuard extends PilotCommandEffectGuard {
      constructor() {
        super(
          {
            assertEffectsAllowed: async () => {
              throw new Error("CORPORATE_WORKER_GUARD_UNINITIALIZED");
            },
          } as unknown as PilotEffectGuard,
          async () => undefined,
        );
      }
      override async assertCommandAllowed(
        command: Parameters<PilotCommandEffectGuard["assertCommandAllowed"]>[0],
      ): Promise<void> {
        if (!liveGuard) throw new Error("CORPORATE_WORKER_GUARD_UNINITIALIZED");
        await liveGuard.assertCommandAllowed(command);
      }
    }
    const deferredGuard = new DeferredGuard();
    const commands = new CorporateWorkerCommandContext(source, deferredGuard);
    const connectors = createCorporateVaultConnectorFactories(
      source,
      network,
      vaultConfig,
      commands,
      policyValidation,
    );
    if (process.env.AWP_DEV_HERMES_MM_DM_PROBE_ENABLED === "true")
      await runDevMmDmProbe({
        source,
        env: process.env,
        config: vaultConfig,
        vaultNetwork: network,
        credentials: connectors.workloadCredentials,
        validUntil: network.policy.validUntil,
        ...(ca ? { ca } : {}),
      });
    let poll: Awaited<ReturnType<typeof createDevMmPollRuntime>> | undefined;
    let creationAdmission: ReturnType<typeof createWorkerPilotTransactionalAdmission> | undefined;
    if (process.env.AWP_DEV_MM_JIRA_CREATE_ENABLED === "true" && !devMmPollingEnabled(process.env))
      throw new Error("DEV_MM_CREATE_POLL_REQUIRED");
    if (process.env.AWP_DEV_MM_JIRA_ASSIGN_ENABLED === "true" &&
      (process.env.AWP_DEV_MM_JIRA_CREATE_ENABLED !== "true" || !devMmPollingEnabled(process.env)))
      throw new Error("DEV_MM_ASSIGN_POLL_CREATE_REQUIRED");
    let assigneeReader:
      | ((target: { connectionId: string; externalEntityId: string }) => Promise<string | null>)
      | undefined;
    let assigneeIdentityReader:
      | ((target: {
          connectionId: string;
          externalEntityId: string;
        }) => ReturnType<
          ReturnType<typeof createCorporateJiraAuthoritativeReadHandler>["readAssigneeIdentity"]
        >)
      | undefined;
    let taskReader:
      | ((target: {
          connectionId: string;
          externalEntityId: string;
        }) => ReturnType<
          ReturnType<typeof createCorporateJiraAuthoritativeReadHandler>["readTask"]
        >)
      | undefined;
    if (devMmPollingEnabled(process.env)) {
      if (
        deploymentPolicy.workspaceId !== devQaWorkspaceId ||
        deploymentPolicy.projectIds.length !== 1 ||
        deploymentPolicy.projectIds[0] !== devQaProjectId
      ) {
        logDevMmPollLoop("STOPPED", "SCOPE_DENIED");
        throw new Error("DEV_MM_POLL_SCOPE_DENIED");
      }
      try {
        let creation: Parameters<typeof createDevMmPollRuntime>[0]["creation"];
        if (process.env.AWP_DEV_MM_JIRA_CREATE_ENABLED === "true") {
          const qa = existingGrants.filter(({ binding }) => binding.provider === "JIRA");
          const create = vaultConfig.connectors.filter(({ grant }) => grant.binding.provider === "JIRA" &&
            grant.binding.ref.id === "0f8d6676-95bd-4fc2-bda8-bf6d9f149107");
          if (qa.length !== 1 || create.length !== 1) throw new Error("DEV_MM_CREATE_WORKER_BINDING_INVALID");
          const refs = await loadDevMmJiraCreateRefs({ source, deployment: deploymentPolicy, env: process.env,
            component: "worker", qaConnectionRef: qa[0]!.binding.connectionRef });
          const binding = create[0]!.grant.binding;
          if (!samePilotRef(binding.ref, refs.bindingRef) || !samePilotRef(binding.profileRef, refs.profileRef) ||
            !samePilotRef(binding.connectionRef, refs.connectionRef)) throw new Error("DEV_MM_CREATE_WORKER_BINDING_INVALID");
          creation = { connectionId: refs.connectionRef.id, identityIssuer: environment.identityIssuer, bindingRef: refs.bindingRef,
            profileRef: refs.profileRef, mappingRef: refs.mappingRef,
            endpoint: binding.endpoint, transport: connectors.factories.jiraTransport(binding.ref.id),
            admission: {
              persist: async (manager, command) => {
                if (!creationAdmission) throw new Error("DEV_MM_CREATE_ADMISSION_UNAVAILABLE");
                await creationAdmission.persist(manager, command);
              },
              assertReplay: async (manager, command) => {
                if (!creationAdmission) throw new Error("DEV_MM_CREATE_ADMISSION_UNAVAILABLE");
                await creationAdmission.assertReplay(manager, command);
              },
            } };
        }
        let agentSearch: ReturnType<typeof createDevMmLabelledSearchHttp> | undefined;
        if (
          process.env.AWP_ENVIRONMENT === "NON_PROD" &&
          process.env.AWP_SUPERADMIN_ENVIRONMENT === "dev" &&
          process.env.AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED === "true" &&
          process.env.AWP_DEV_HERMES_MM_AGENT_ENABLED === "true"
        ) {
          const jira = existingGrants.filter(({ binding }) => binding.provider === "JIRA");
          const binding = jira[0]?.binding;
          if (
            jira.length !== 1 || !binding || binding.workspaceId !== devQaWorkspaceId ||
            binding.projectId !== devQaProjectId || binding.mode !== "CORPORATE" ||
            binding.endpoint !== "https://tasks.sberdevices.ru"
          ) throw new Error("DEV_MM_AGENT_JIRA_BINDING_DENIED");
          agentSearch = createDevMmLabelledSearchHttp({
            endpoint: binding.endpoint,
            transport: connectors.factories.jiraTransport(binding.ref.id),
          });
        }
        poll = await createDevMmPollRuntime({
          source,
          env: process.env,
          config: vaultConfig,
          vaultNetwork: network,
          credentials: connectors.workloadCredentials,
          validUntil: network.policy.validUntil,
          deployment: deploymentPolicy,
          ...(creation ? { creation } : {}),
          ...(agentSearch ? { agentSearch } : {}),
          readAssignee: async (target) => {
            if (!assigneeReader) throw new Error("DEV_MM_JIRA_READ_UNAVAILABLE");
            return await assigneeReader(target);
          },
          readAssigneeIdentity: async (target) => {
            if (!assigneeIdentityReader) throw new Error("DEV_MM_JIRA_READ_UNAVAILABLE");
            return await assigneeIdentityReader(target);
          },
          readTask: async (target) => {
            if (!taskReader) throw new Error("DEV_MM_JIRA_READ_UNAVAILABLE");
            return await taskReader(target);
          },
          ...(ca ? { ca } : {}),
        });
      } catch (error) {
        logDevMmPollLoop(
          "STOPPED",
          error instanceof Error && error.message === "DEV_MM_POLL_POLICY_MISSING"
            ? "POLICY_MISSING"
            : error instanceof Error && error.message === "DEV_MM_POLL_MAPPING_MISSING"
              ? "MAPPING_MISSING"
              : "STARTUP_FAILED",
        );
        throw error;
      }
    } else {
      logDevMmPollLoop("DISABLED", "FLAG_DISABLED");
    }
    const composition = createCorporateStartupComposition({
      environment,
      network,
      connectors,
      imageDigest: process.env.AWP_RUNTIME_IMAGE_DIGEST ?? "",
      ...(devMode ? { policyValidation } : {}),
    });
    const telemetryPublication = approved.publications.find(
      (item) => item.kind === "TELEMETRY_POLICY",
    );
    const endpoint = deploymentPolicy.endpoints.find((item) => item.purpose === "telemetry");
    if (
      !telemetryPublication ||
      (!endpoint && !(devMode && telemetryPublication.document.export === "DISABLED_DEV")) ||
      !samePilotRef(telemetryPublication.ref, deploymentPolicy.telemetryPolicyRef) ||
      pilotContentHash(telemetryPublication.document) !== telemetryPublication.ref.contentHash
    )
      throw new Error("CORPORATE_TELEMETRY_POLICY_REQUIRED");
    const telemetryPolicy = {
      ...telemetryPublication.document,
      component: "worker",
    } as unknown as TelemetryPolicy;
    if (
      telemetryPolicy.mode !== "CORPORATE" ||
      (endpoint && telemetryPolicy.collectorOrigin !== endpoint.allowedOrigin)
    )
      throw new Error("CORPORATE_TELEMETRY_POLICY_INVALID");
    if (devMode && telemetryPublication.document.export === "DISABLED_DEV") {
      telemetry = {
        health: () => ({ ready: false, reasonCode: "TELEMETRY_NOT_OBSERVED" }),
        flush: async () => {},
        shutdown: async () => {},
      };
    } else {
      const transport = createCorporateTelemetryTransport(network);
      const underlying = await startTelemetry(telemetryPolicy, {
        ...transport,
        agentOptions: {
          ...network.agentOptionsForOrigin(telemetryPolicy.collectorOrigin),
          ...transport.agentOptions,
        },
        authorizeExport: async (url, signal) =>
          (await network.authorizeEndpoint(url, "POST", signal)) &&
          (await transport.authorizeExport(url, signal)),
      });
      let shutdown: Promise<void> | undefined;
      telemetry = {
        health: () => underlying.health(),
        flush: async () => await underlying.flush(),
        shutdown: async () => await (shutdown ??= underlying.shutdown()),
      };
    }
    const app = await bootstrapWorker(
      telemetry,
      {
        source,
        composition,
        ...(devMode ? { environment } : {}),
        contributions: ({ connectors: factories, deployment }) => {
          const jiraReader = createCorporateJiraAuthoritativeReadHandler({
            source,
            environment,
            grants: existingGrants,
            factories,
          });
          assigneeReader = async (target) =>
            await jiraReader.readAssignee({
              workspaceId: devQaWorkspaceId,
              projectId: devQaProjectId,
              ...target,
            });
          assigneeIdentityReader = async (target) =>
            await jiraReader.readAssigneeIdentity({
              workspaceId: devQaWorkspaceId,
              projectId: devQaProjectId,
              ...target,
            });
          taskReader = async (target) =>
            await jiraReader.readTask({
              workspaceId: devQaWorkspaceId,
              projectId: devQaProjectId,
              ...target,
            });
          const fences = new PublishedPilotFence(
            source,
            deploymentPolicy.workspaceId,
            deploymentPolicy.projectIds,
            "qa.request.confirm",
            policyValidation,
          );
          const effectGuard = new PilotEffectGuard(
            new TypeOrmProjectEffectGuard(source),
            fences,
            deployment.instanceId,
            Date.now,
            deployment,
          );
          creationAdmission = createWorkerPilotTransactionalAdmission(source, fences, effectGuard);
          liveGuard = createStoredPilotCommandEffectGuard(source, effectGuard);
          const workerContributions = createCorporateWorkerContributions({
            source,
            environment,
            grants: existingGrants,
            factories,
            commands,
            connectorAuthority: connectors.authority,
            fences,
            effectGuard,
            allowValidatedIncomplete: process.env.AWP_GITLAB_VALIDATED_INCOMPLETE === "true",
            ports,
          });
          if (!poll) return workerContributions;
          return [
            ...workerContributions,
            closeDispatcherOnlyWorkerContribution("dev-mm-poll", poll),
            ...(poll.createSupport ? [closeWorkerLoopContribution("dev-mm-jira-create", createDevMmCreateWorker({
              source, environment, env: process.env, grants: vaultConfig.connectors.map(({ grant }) => grant),
              factories, commands, ...poll.createSupport,
            }))] : []),
            ...(poll.assignSupport ? [closeWorkerLoopContribution("dev-mm-jira-assign", createDevMmAssignWorker({
              source, environment, env: process.env, grants: vaultConfig.connectors.map(({ grant }) => grant),
              factories, commands, ...poll.assignSupport,
            }))] : []),
          ];
        },
      },
      markStep,
    );
    if (poll) logDevMmPollLoop("STARTED", "OK");
    console.log(
      `source=DB digest=${deploymentPolicy.imageDigest} deploymentId=${deploymentPolicy.deploymentId}`,
    );
    return app;
  } catch (error) {
    try {
      await telemetry?.shutdown();
    } catch {
      console.error("CORPORATE_WORKER_TELEMETRY_SHUTDOWN_FAILED");
    }
    try {
      if (source.isInitialized) await source.destroy();
    } catch {
      console.error("CORPORATE_WORKER_DATABASE_SHUTDOWN_FAILED");
    }
    throw error;
  }
}
