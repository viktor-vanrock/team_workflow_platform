import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { startCorporateQaHost } from "../../../apps/api/src/corporate-host.ts";
import * as corporateMain from "../../../apps/api/src/corporate-main.ts";
import { loadCorporateAgentConfig } from "../../../apps/api/src/extensions/corporate-agent-config.ts";
import { parseCorporateQaHostConfig } from "../../../apps/api/src/extensions/corporate-qa-config.ts";
import * as apiMain from "../../../apps/api/src/main.ts";
import { startCorporateWorkerHost } from "../../../apps/worker/src/corporate-host.ts";
import {
  defaultClassificationCatalog,
  DenyByDefaultAuthorizationPolicy,
  pilotContentHash,
} from "../../../packages/platform-core/src/index.ts";
import { TypeOrmScopedAccessRepository } from "../../../packages/platform-persistence-typeorm/src/index.ts";
import { TypeOrmIntegrationConfigurationRepository } from "../../../packages/platform-persistence-typeorm/src/integration-configuration.repository.ts";
import { PilotRepository } from "../../../packages/platform-persistence-typeorm/src/pilot.repository.ts";
import { RuntimeConfigurationRepository } from "../../../packages/platform-persistence-typeorm/src/runtime-configuration.repository.ts";
import {
  finalizeWorkspaceIdentityPolicy,
  workspaceIdentityPolicyDocument,
} from "../../../packages/runtime-composition/src/bootstrap/workspace-identity-policy.ts";
import { loadWorkspaceInstallationConfig } from "../../../packages/runtime-composition/src/bootstrap/workspace-installation.ts";
import * as runtime from "../../../packages/runtime-composition/src/index.ts";
import { loadDevQaDeployment } from "../../../packages/runtime-composition/src/pilot/dev-qa-database.ts";
import { VaultSecretResolver } from "../../../packages/runtime-composition/src/security/vault-secret-resolver.ts";
import { generateDevBootstrapDeployment } from "../../../tools/deploy/dev-bootstrap-deployment.mts";
import { publishDevJiraProjectBinding } from "../../../tools/deploy/dev-jira-binding.mts";
import { publishDevJiraNetworkPolicy } from "../../../tools/deploy/dev-jira-network-bootstrap.mts";
import { publishDevJiraConfiguration } from "../../../tools/deploy/dev-jira-publication.mts";
import {
  publishDevRuntimeBundle,
  publishGeneratedDevRuntime,
} from "../../../tools/deploy/dev-runtime-bootstrap.mts";
import { startUs3DatabaseFixture, stopUs3DatabaseFixture } from "../../support/002-us3-database.ts";
import { seedDevPilotFixture } from "../../support/008-dev-pilot-fixture.ts";
import { POSTGRES_TEST_IMAGES } from "../../testcontainers.config.ts";

// Select an existing seeded HUMAN for the test demo set; production has a fixed member.
vi.mock(
  "../../../packages/runtime-composition/src/pilot/dev-pilot-proof.ts",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("../../../packages/runtime-composition/src/pilot/dev-pilot-proof.ts")
    >()),
    devPilotPrincipalId: "30000000-0000-4000-8000-000000000003",
  }),
);

vi.mock("node:dns/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:dns/promises")>();
  return {
    ...original,
    lookup: async (hostname: string, options: { all: true; verbatim: true }) =>
      hostname === "sso.sberdevices.ru"
        ? [{ address: "192.0.2.1", family: 4 }]
        : hostname === "tasks.sberdevices.ru"
          ? [{ address: "10.135.255.197", family: 4 }]
          : hostname === "vault.dev.sberdevices.ru"
            ? [{ address: "172.18.0.143", family: 4 }]
            : await original.lookup(hostname, options),
  };
});

const env = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" };
const kinds = [
  "INPUT_PACKAGE",
  "IDENTITY_POLICY",
  "SECRET_RESOLVER_POLICY",
  "SIGNING_POLICY",
  "TELEMETRY_POLICY",
  "NETWORK_POLICY",
  "ARTIFACT_POLICY",
  "MODEL_POLICY",
  "RECOVERY_POLICY",
  "CONNECTOR_BINDING",
  "CONNECTOR_BINDING",
  "CONNECTOR_BINDING",
] as const;

function bundle(workspaceId: string, projectId: string, actorId: string) {
  const configurations = kinds.map((kind, index) => {
    const document = { setting: `setting-${index}` };
    const id: string = randomUUID();
    return {
      expectedRowVersion: 0,
      publication: {
        schemaVersion: 1 as const,
        workspaceId,
        projectIds: [projectId],
        kind,
        ref: { id, version: 1, contentHash: pilotContentHash(document) },
        document,
        publishedBy: actorId,
        publishedAt: new Date(Date.now() - 1000).toISOString(),
        validUntil: new Date(Date.now() + 600000).toISOString(),
        correlationId: randomUUID(),
      },
    };
  });
  const refs = configurations.map(({ publication }) => publication.ref);
  const deploymentPolicy = {
    schemaVersion: 1,
    deploymentId: randomUUID(),
    version: 1,
    deploymentProfile: "integration",
    runtimeProfile: "non-local",
    environmentScope: "NON_PROD",
    compositionKey: "qa-jira-gitlab-mattermost-test",
    workspaceId,
    projectIds: [projectId],
    imageDigest: `sha256:${"a".repeat(64)}`,
    artifactMode: "GITLAB_ONLY",
    inputPackageRef: refs[0],
    identityPolicyRef: refs[1],
    secretResolverPolicyRef: refs[2],
    signingPolicyRef: refs[3],
    telemetryPolicyRef: refs[4],
    networkPolicyRef: refs[5],
    artifactPolicyRef: refs[6],
    modelPolicyRef: refs[7],
    recoveryPolicyRef: refs[8],
    connectorBindings: ["jira", "gitlab", "mattermost"].map((provider, index) => ({
      provider,
      ref: refs[index + 9],
    })),
    endpoints: [
      {
        purpose: "identity",
        url: "https://identity.example/oidc",
        allowedOrigin: "https://identity.example",
      },
    ],
  };
  const recordBody = {
    id: deploymentPolicy.deploymentId,
    version: 1,
    schemaVersion: 1 as const,
    kind: "DEPLOYMENT" as const,
    workspaceId,
    projectId,
    actorRef: actorId,
    correlationId: randomUUID(),
    createdAt: new Date().toISOString(),
    body: deploymentPolicy,
  };
  return {
    schemaVersion: 1,
    deploymentPolicy,
    configurations,
    deployments: [
      {
        expectedRowVersion: 0,
        record: { ...recordBody, contentHash: pilotContentHash(recordBody) },
      },
    ],
  };
}

describe.runIf(process.env.AWP_RUN_CONTAINER_TESTS === "true")(
  "dev runtime bootstrap PostgreSQL",
  () => {
    it.each(["absent", "present", "partial"] as const)(
      "starts qa-api from published DB configuration without Vault JSON (credentials=%s)",
      async (credentials) => {
        const fixture = await startUs3DatabaseFixture({ postgresImage: POSTGRES_TEST_IMAGES[0] });
        const directory = mkdtempSync(join(tmpdir(), "awp-bootstrap-host-"));
        const log = vi.spyOn(console, "log").mockImplementation(() => {});
        const corporateBootstrap = vi.spyOn(corporateMain, "bootstrapCorporateQaApplication");
        const apiBootstrap = vi.spyOn(apiMain, "bootstrapApi");
        const prepareDatabase = vi.spyOn(runtime, "prepareDevQaDatabase");
        const originalLoadDeployment = runtime.loadDevQaDeployment;
        const loadDeployment = vi.spyOn(runtime, "loadDevQaDeployment");
        const loadEnvironment = vi.spyOn(runtime, "loadEnvironment");
        const expectDatabaseClosed = () => {
          const result = prepareDatabase.mock.results.at(-1);
          if (!result || result.type !== "return") throw new Error("EXPECTED_DATABASE_SOURCE");
          expect(result.value.source.isInitialized).toBe(false);
        };
        let app: Awaited<ReturnType<typeof startCorporateQaHost>> | undefined;
        try {
          const workspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
          const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
          await fixture.source.query(
            "INSERT INTO workspaces(id,key,name,state) VALUES($1,'bootstrap-qa','QA','ACTIVE')",
            [workspaceId],
          );
          await fixture.source.query(
            "INSERT INTO projects(id,workspace_id,key,name,state,classification_key) VALUES($1,$2,'bootstrap-qa','QA','ACTIVE','INTERNAL')",
            [projectId, workspaceId],
          );
          const original = loadWorkspaceInstallationConfig({
            AWP_WORKSPACE_CONFIG_PATH: "infra/deploy/workspace.config.example.json",
          });
          const issuer = "https://sso.sberdevices.ru/realms/sberdevices";
          const networkDocument = {
            mode: original.network.mode,
            validUntil: new Date(Date.now() + 3_600_000).toISOString(),
            deadlineMs: original.network.deadlineMs,
            maximumRequestBytes: original.network.maximumRequestBytes,
            maximumResponseBytes: original.network.maximumResponseBytes,
            endpoints: [
              {
                origin: "https://sso.sberdevices.ru",
                addressRanges: ["192.0.2.1/32"],
                routes: [
                  {
                    path: "/realms/sberdevices/protocol/openid-connect/certs",
                    match: "EXACT" as const,
                    methods: ["GET"],
                    queryKeys: [],
                  },
                  {
                    path: "/realms/sberdevices/protocol/openid-connect/token",
                    match: "EXACT" as const,
                    methods: ["POST"],
                    queryKeys: [],
                  },
                ],
              },
            ],
          };
          const workspace = finalizeWorkspaceIdentityPolicy({
            ...original,
            tokens: {
              ...original.tokens,
              issuer,
              jwksUri: `${issuer}/protocol/openid-connect/certs`,
            },
            session: {
              ...original.session,
              browserOrigin: "https://workflow-platform.dev.sberdevices.ru",
              callbackUrl: "https://workflow-platform.dev.sberdevices.ru/api/v1/auth/callback",
              authorizationEndpoint: `${issuer}/protocol/openid-connect/auth`,
              tokenEndpoint: `${issuer}/protocol/openid-connect/token`,
            },
            network: {
              ...networkDocument,
              ref: {
                id: "qa-workspace-network",
                version: 1,
                contentHash: pilotContentHash(networkDocument) as `sha256:${string}`,
              },
            },
          });
          const path = join(directory, "workspace.json");
          const keys = join(directory, "session-keys.json");
          writeFileSync(path, JSON.stringify(workspace));
          writeFileSync(
            keys,
            JSON.stringify({ [workspace.encryptionKeyId]: Buffer.alloc(32, 1).toString("base64") }),
          );
          const cert = join(directory, "cert.pem");
          const key = join(directory, "key.pem");
          writeFileSync(cert, "test certificate");
          writeFileSync(key, "test key");
          const digest = `sha256:${"a".repeat(64)}`;
          const qaEnv = {
            ...env,
            AWP_QA_WITHOUT_PROVIDERS_DEV: "true",
            AWP_WORKSPACE_CONFIG_PATH: path,
            AWP_DEV_BOOTSTRAP_SSO_CIDRS: "192.0.2.1/32",
            AWP_DEV_BOOTSTRAP_VAULT_CIDRS: "172.18.0.143/32",
            AWP_RUNTIME_IMAGE_DIGEST: digest,
          };
          let deployment = await publishGeneratedDevRuntime(fixture.source, qaEnv);
          const environment: Record<string, string | undefined> = {
            ...qaEnv,
            NODE_ENV: "test",
            AWP_PILOT_ADAPTER_MODE: "controlled-sandbox",
            AWP_RUNTIME_PROFILE: "non-local",
            AWP_COMPOSITION: deployment.compositionKey,
            AWP_DATABASE_URL: fixture.postgres.url,
            AWP_WORKSPACE_DATABASE_URL: fixture.postgres.url,
            AWP_WORKSPACE_DATABASE_URL_FILE: undefined,
            AWP_WORKSPACE_DATABASE_TLS: "disable",
            AWP_EXTERNAL_NETWORK_MODE: "allowlisted",
            AWP_MOCK_HUB_URL: undefined,
            AWP_IDENTITY_ISSUER: workspace.tokens.issuer,
            AWP_IDENTITY_AUDIENCE: workspace.tokens.audience,
            AWP_SESSION_KEYS_PATH: keys,
            AWP_DEPLOYMENT_CONFIG: undefined,
            AWP_CORPORATE_QA_CONFIG_PATH: undefined,
            AWP_CORPORATE_AGENT_CONFIG_PATH: undefined,
            AWP_CORPORATE_VAULT_CONFIG_PATH: join(directory, "absent-vault"),
            AWP_CORPORATE_SIGNING_CONFIG_PATH: join(directory, "absent-signing"),
            AWP_CORPORATE_REPORT_POLICY_PATH: join(directory, "absent-policy"),
            AWP_CORPORATE_REPORT_LOCATORS_PATH: join(directory, "absent-locators"),
            AWP_TELEMETRY_CLIENT_CERT_PATH: credentials === "absent" ? undefined : cert,
            AWP_TELEMETRY_CLIENT_KEY_PATH: credentials === "present" ? key : undefined,
            PORT: "0",
          };
          for (const [key, value] of Object.entries(environment)) vi.stubEnv(key, value);
          let jiraBinding: Awaited<ReturnType<typeof publishDevJiraProjectBinding>> | undefined;
          const installJiraFixture = async () => {
            await publishDevJiraNetworkPolicy(fixture.source, qaEnv);
            const refs = await publishDevJiraConfiguration(fixture.source, qaEnv);
            jiraBinding = await publishDevJiraProjectBinding(fixture.source, qaEnv, refs);
            await seedDevPilotFixture(fixture.source, qaEnv, jiraBinding.integrationBindingRef);
            deployment = await publishGeneratedDevRuntime(fixture.source, qaEnv, jiraBinding);
          };
          if (credentials === "absent") {
            vi.stubEnv("AWP_DATABASE_URL", "invalid-database-url");
            vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", undefined);
            await expect(startCorporateQaHost()).rejects.toThrow(
              "BLOCKED_INPUT:AWP_DEPLOYMENT_CONFIG",
            );
            expect(prepareDatabase).not.toHaveBeenCalled();
            expect(loadEnvironment).toHaveBeenCalledOnce();
            vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "dev");
            vi.stubEnv("AWP_QA_WITHOUT_PROVIDERS_DEV", undefined);
            await expect(startCorporateQaHost()).rejects.toThrow(
              "BLOCKED_INPUT:AWP_DEPLOYMENT_CONFIG",
            );
            expect(prepareDatabase).not.toHaveBeenCalled();
            expect(loadEnvironment).toHaveBeenCalledTimes(2);
            vi.stubEnv("AWP_QA_WITHOUT_PROVIDERS_DEV", "true");
            vi.stubEnv("AWP_DATABASE_URL", fixture.postgres.url);
            vi.stubEnv("AWP_DEPLOYMENT_CONFIG", JSON.stringify(deployment));
            vi.stubEnv("AWP_RUNTIME_IMAGE_DIGEST", `sha256:${"b".repeat(64)}`);
            await expect(startCorporateQaHost()).rejects.toThrow(
              "CORPORATE_QA_DEPLOYMENT_NOT_FOUND",
            );
            expectDatabaseClosed();
            vi.stubEnv("AWP_RUNTIME_IMAGE_DIGEST", digest);
            vi.stubEnv("AWP_DEPLOYMENT_CONFIG", undefined);
            vi.stubEnv(
              "AWP_DATABASE_URL",
              fixture.postgres.url.replace(/\/[a-zA-Z0-9_]+$/u, "/other"),
            );
            await expect(startCorporateQaHost()).rejects.toThrow(
              "CORPORATE_QA_DATABASE_URL_MISMATCH",
            );
            vi.stubEnv("AWP_DATABASE_URL", fixture.postgres.url);
            loadDeployment.mockImplementationOnce(async (...args) => {
              const result = await originalLoadDeployment(...args);
              vi.stubEnv("AWP_WORKSPACE_DATABASE_TLS", "verify-full");
              return result;
            });
            await expect(startCorporateQaHost()).rejects.toThrow(
              "CORPORATE_QA_DATABASE_URL_MISMATCH",
            );
            expectDatabaseClosed();
            vi.stubEnv("AWP_WORKSPACE_DATABASE_TLS", "disable");
            writeFileSync(
              path,
              JSON.stringify({ ...workspace, tokens: { ...workspace.tokens, audience: "other" } }),
            );
            vi.stubEnv("AWP_IDENTITY_AUDIENCE", "other");
            await expect(startCorporateQaHost()).rejects.toThrow(
              "CORPORATE_QA_IDENTITY_CONFIGURATION_MISMATCH",
            );
            expectDatabaseClosed();
            writeFileSync(path, JSON.stringify(workspace));
            vi.stubEnv("AWP_IDENTITY_AUDIENCE", workspace.tokens.audience);
            await expect(startCorporateQaHost()).rejects.toThrow(
              "CORPORATE_QA_DEV_JIRA_BINDING_INVALID",
            );
            expectDatabaseClosed();
            await installJiraFixture();
            const bindingId = randomUUID();
            await fixture.source.query(
              "INSERT INTO project_integration_binding_headers(id,workspace_id,project_id,key,current_published_version) VALUES($1,$2,$3,'test-binding',1)",
              [bindingId, workspaceId, projectId],
            );
            await expect(startCorporateQaHost()).rejects.toThrow(
              "CORPORATE_QA_DEV_JIRA_BINDING_INVALID",
            );
            expectDatabaseClosed();
            await fixture.source.query(
              "DELETE FROM project_integration_binding_headers WHERE id=$1",
              [bindingId],
            );
            await fixture.source.query(
              "UPDATE identities SET kind='HUMAN' WHERE issuer='urn:awp:bootstrap' AND subject='dev-qa-agent'",
            );
            await expect(startCorporateQaHost()).rejects.toThrow(
              "CORPORATE_QA_DEV_SERVICE_IDENTITY_INVALID",
            );
            expectDatabaseClosed();
            await fixture.source.query(
              "UPDATE identities SET kind='SERVICE' WHERE issuer='urn:awp:bootstrap' AND subject='dev-qa-agent'",
            );
            corporateBootstrap.mockRejectedValueOnce(new Error("TEST_STARTUP_FAILURE"));
            await expect(startCorporateQaHost()).rejects.toThrow("TEST_STARTUP_FAILURE");
            expectDatabaseClosed();
            corporateBootstrap.mockClear();
            apiBootstrap.mockClear();
          }
          if (credentials !== "absent") {
            await installJiraFixture();
            await expect(startCorporateQaHost()).rejects.toThrow(
              "CORPORATE_TELEMETRY_POLICY_REQUIRED",
            );
            expectDatabaseClosed();
            return;
          }
          app = await startCorporateQaHost();
          expect((await fetch(`${await app.getUrl()}/health/ready`)).status).toBe(200);
          expect(log).toHaveBeenCalledWith(
            `source=DB digest=${digest} deploymentId=${deployment.deploymentId} version=${deployment.version}`,
          );
          expect(log).toHaveBeenCalledWith(
            "AWP_QA_WITHOUT_PROVIDERS_DEV active, providers: jira=CONFIGURED, mattermost=NOT_CONFIGURED, gitlab=NOT_CONFIGURED, signing=NOT_CONFIGURED",
          );
          expect(corporateBootstrap).toHaveBeenCalledOnce();
          expect(apiBootstrap).toHaveBeenCalledOnce();
          expect(apiBootstrap.mock.calls[0]![2]).toBe(corporateBootstrap.mock.calls[0]![4]);
          expect(log).toHaveBeenCalledWith("telemetry=DISABLED_DEV");
          expect(log.mock.calls.map((call) => call.join(" ")).join("\n")).not.toContain(
            fixture.postgres.url,
          );
          if (credentials === "absent") {
            vi.stubEnv("AWP_DEV_WORKER_CONFIG_SOURCE", "DB");
            vi.stubEnv("AWP_IDENTITY_ISSUER", undefined);
            vi.stubEnv("AWP_IDENTITY_AUDIENCE", undefined);
            vi.stubEnv("AWP_DEPLOYMENT_CONFIG", undefined);
            vi.stubEnv("WORKER_HEALTH_PORT", "0");
            const resolveSecret = vi.spyOn(VaultSecretResolver.prototype, "resolve");
            const pilotPublish = vi.spyOn(PilotRepository.prototype, "publish");
            const configurationPublish = vi.spyOn(
              RuntimeConfigurationRepository.prototype,
              "publish",
            );
            const integrationPublish = vi.spyOn(
              TypeOrmIntegrationConfigurationRepository.prototype,
              "publish",
            );
            const startup = vi.spyOn(runtime.DeploymentStartup.prototype, "start");
            const worker = await startCorporateWorkerHost();
            let secondWorker: Awaited<ReturnType<typeof startCorporateWorkerHost>> | undefined;
            let revisedWorker: Awaited<ReturnType<typeof startCorporateWorkerHost>> | undefined;
            try {
              const scope = { workspaceId, projectId };
              const fences = new runtime.PublishedPilotFence(fixture.source, workspaceId, [
                projectId,
              ]);
              const oldFence = await fences.current(scope);
              expect(oldFence).toBeDefined();
              const oldStartup = startup.mock.contexts[0] as runtime.DeploymentStartup;
              expect(oldFence!.runtimeInstanceId).toBe(oldStartup.instanceId);
              secondWorker = await startCorporateWorkerHost();
              const currentFence = await fences.current(scope);
              expect(currentFence?.runtimeInstanceId).not.toBe(oldFence!.runtimeInstanceId);
              expect(currentFence?.fenceRef.version).toBe(oldFence!.fenceRef.version + 1);
              const oldGuard = new runtime.PilotEffectGuard(
                new runtime.TypeOrmProjectEffectGuard(fixture.source),
                fences,
                oldStartup.instanceId,
                Date.now,
                oldStartup,
              );
              await expect(
                oldGuard.assertEffectsAllowed(scope, 1, {
                  principalId: oldFence!.principalIds[0]!,
                  purpose: "BUSINESS",
                  fenceRef: oldFence!.fenceRef,
                  deploymentRef: oldFence!.deploymentRef,
                  cohortRef: oldFence!.cohortRef,
                }),
              ).rejects.toThrow("PILOT_EFFECT_FENCED");
              expect((await fetch(`${await worker.getUrl()}/health/ready`)).status).toBe(200);
              expect((await fetch(`${await secondWorker.getUrl()}/health/ready`)).status).toBe(200);
              expect(log).toHaveBeenCalledWith(
                `source=DB digest=${digest} deploymentId=${deployment.deploymentId}`,
              );
              expect(
                resolveSecret.mock.calls.every(
                  ([ref]) => ref === "secretref://dev/jira" || ref === "secretref://dev/jira-write",
                ),
              ).toBe(true);
              expect(pilotPublish).toHaveBeenCalledTimes(2);
              expect(pilotPublish.mock.calls.every(([record]) => record.kind === "FENCE")).toBe(
                true,
              );
              expect(configurationPublish).not.toHaveBeenCalled();
              expect(integrationPublish).not.toHaveBeenCalled();
              const nextDigest = `sha256:${"b".repeat(64)}`;
              const nextDeployment = await publishGeneratedDevRuntime(
                fixture.source, { ...qaEnv, AWP_RUNTIME_IMAGE_DIGEST: nextDigest }, jiraBinding,
              );
              expect(nextDeployment.version).toBe(deployment.version + 1);
              vi.stubEnv("AWP_RUNTIME_IMAGE_DIGEST", nextDigest);
              revisedWorker = await startCorporateWorkerHost();
              const revisedFence = await fences.current(scope);
              expect(revisedFence?.fenceRef.version).toBe(currentFence!.fenceRef.version + 1);
              expect(revisedFence?.deploymentRef.version).toBe(nextDeployment.version);
              expect(await fixture.source.query(
                "SELECT count(*)::int AS count FROM pilot_record_headers WHERE workspace_id=$1 AND project_id=$2 AND kind='FENCE'",
                [workspaceId, projectId],
              )).toEqual([{ count: 1 }]);
              await expect(oldGuard.assertEffectsAllowed(scope, 1, {
                principalId: oldFence!.principalIds[0]!, purpose: "BUSINESS",
                fenceRef: oldFence!.fenceRef, deploymentRef: oldFence!.deploymentRef,
                cohortRef: oldFence!.cohortRef,
              })).rejects.toThrow();
              const fenceOnlyOldGuard = new runtime.PilotEffectGuard(
                new runtime.TypeOrmProjectEffectGuard(fixture.source), fences,
                oldStartup.instanceId, Date.now, { assertReady: async () => {} },
              );
              await expect(fenceOnlyOldGuard.assertEffectsAllowed(scope, 1, {
                principalId: oldFence!.principalIds[0]!, purpose: "BUSINESS",
                fenceRef: oldFence!.fenceRef, deploymentRef: oldFence!.deploymentRef,
                cohortRef: oldFence!.cohortRef,
              })).rejects.toThrow("PILOT_EFFECT_FENCED");
              const fenceOnlyNewGuard = new runtime.PilotEffectGuard(
                new runtime.TypeOrmProjectEffectGuard(fixture.source), fences,
                revisedFence!.runtimeInstanceId, Date.now, { assertReady: async () => {} },
              );
              await expect(fenceOnlyNewGuard.assertEffectsAllowed(scope, 1, {
                principalId: oldFence!.principalIds[0]!, purpose: "BUSINESS",
                fenceRef: oldFence!.fenceRef, deploymentRef: revisedFence!.deploymentRef,
                cohortRef: revisedFence!.cohortRef,
              })).rejects.toThrow("PILOT_PIN_CONFLICT");
            } finally {
              await revisedWorker?.close();
              await secondWorker?.close();
              await worker.close();
              vi.stubEnv("AWP_RUNTIME_IMAGE_DIGEST", `sha256:${"b".repeat(64)}`);
              resolveSecret.mockRestore();
              pilotPublish.mockRestore();
              configurationPublish.mockRestore();
              integrationPublish.mockRestore();
              startup.mockRestore();
              vi.stubEnv("AWP_IDENTITY_ISSUER", workspace.tokens.issuer);
              vi.stubEnv("AWP_IDENTITY_AUDIENCE", workspace.tokens.audience);
            }
            await app.close();
            app = undefined;
            await fixture.source.query(
              "UPDATE runtime_configuration_headers SET state='REVOKED',row_version=row_version+1 WHERE workspace_id=$1 AND configuration_id=$2",
              [workspaceId, deployment.identityPolicyRef.id],
            );
            await expect(startCorporateQaHost()).rejects.toThrow("DEPLOYMENT_INPUT_UNAVAILABLE");
            expectDatabaseClosed();
          }
        } finally {
          await app?.close();
          vi.unstubAllEnvs();
          log.mockRestore();
          corporateBootstrap.mockRestore();
          apiBootstrap.mockRestore();
          prepareDatabase.mockRestore();
          loadDeployment.mockRestore();
          loadEnvironment.mockRestore();
          rmSync(directory, { recursive: true, force: true });
          await stopUs3DatabaseFixture(fixture);
        }
      },
      120_000,
    );
    it.each(POSTGRES_TEST_IMAGES)(
      "generates and atomically publishes the dev deployment without duplicates on %s",
      async (image) => {
        const fixture = await startUs3DatabaseFixture({ postgresImage: image });
        const directory = mkdtempSync(join(tmpdir(), "awp-generated-bootstrap-"));
        const path = join(directory, "workspace.json");
        const workspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
        const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
        const log = vi.spyOn(console, "log").mockImplementation(() => {});
        try {
          await fixture.source.query(
            "INSERT INTO workspaces(id,key,name,state) VALUES($1,'bootstrap-qa','QA','ACTIVE')",
            [workspaceId],
          );
          await fixture.source.query(
            "INSERT INTO projects(id,workspace_id,key,name,state,classification_key) VALUES($1,$2,'bootstrap-qa','QA','ACTIVE','INTERNAL')",
            [projectId, workspaceId],
          );
          const original = loadWorkspaceInstallationConfig({
            AWP_WORKSPACE_CONFIG_PATH: "infra/deploy/workspace.config.example.json",
          });
          const workspace = finalizeWorkspaceIdentityPolicy({
            ...original,
            tokens: { ...original.tokens, issuer: "https://sso.sberdevices.ru/realms/sberdevices" },
            session: {
              ...original.session,
              browserOrigin: "https://workflow-platform.dev.sberdevices.ru",
              callbackUrl: "https://workflow-platform.dev.sberdevices.ru/api/v1/auth/callback",
            },
            network: {
              ...original.network,
              validUntil: new Date(Date.now() + 3_600_000).toISOString(),
            },
          });
          writeFileSync(path, JSON.stringify(workspace));
          const qaEnv = {
            ...env,
            AWP_QA_WITHOUT_PROVIDERS_DEV: "true",
            AWP_WORKSPACE_CONFIG_PATH: path,
            AWP_DEV_BOOTSTRAP_SSO_CIDRS: "192.0.2.1/32",
            AWP_DEV_BOOTSTRAP_VAULT_CIDRS: "172.18.0.143/32",
            AWP_RUNTIME_IMAGE_DIGEST: `sha256:${"a".repeat(64)}`,
          };
          const generated = generateDevBootstrapDeployment(qaEnv);
          expect(generated.deployment.networkPolicyRef.id).toBe("qa-jira-network");
          const deployment = await publishGeneratedDevRuntime(fixture.source, qaEnv);
          expect(deployment).toEqual(generated.deployment);
          const lines = log.mock.calls.map(([value]) => String(value));
          expect(lines).toHaveLength(5);
          const validity = lines.find((line) =>
            line.startsWith(
              `DEV_RUNTIME_BOOTSTRAP_VALIDITY validUntil=${workspace.network.validUntil} remainingSeconds=`,
            ),
          );
          expect(validity).toMatch(/ remainingSeconds=\d+$/u);
          const getOutput = (name: string) => {
            const prefix = `${name}=`;
            const line = lines.find((value) => value.startsWith(prefix));
            expect(line).toBeDefined();
            return line!.slice(prefix.length);
          };
          const policyHash = pilotContentHash(deployment);
          expect(JSON.parse(getOutput("AWP_DEPLOYMENT_CONFIG")) as unknown).toEqual(deployment);
          expect(getOutput("deploymentPolicyHash")).toBe(policyHash);
          const runtimeEnvironment = {
            profile: "non-local",
            environmentScope: "NON_PROD",
            deployment,
          } as never;
          const qaConfig: unknown = JSON.parse(getOutput("CORPORATE_QA_CONFIG"));
          expect(
            parseCorporateQaHostConfig(qaConfig, runtimeEnvironment, {
              component: "api",
              env: qaEnv,
            }),
          ).toMatchObject({
            deploymentPolicyHash: policyHash,
            readinessPins: [],
            dodPins: [],
            defectPins: [],
            completionPins: [],
          });
          const agentOutput = getOutput("CORPORATE_AGENT_CONFIG");
          const agentPath = join(directory, "agent.json");
          writeFileSync(agentPath, agentOutput);
          const agentConfig = loadCorporateAgentConfig(runtimeEnvironment, {
            AWP_CORPORATE_AGENT_CONFIG_PATH: agentPath,
          });
          expect(agentConfig).toHaveLength(1);
          expect(agentConfig[0]?.actions).toEqual([
            {
              action: "facts.read",
              humanPermission: "work-item.read",
              servicePermission: "work-item.read",
            },
            {
              action: "work-item.read",
              humanPermission: "work-item.read",
              servicePermission: "work-item.read",
            },
          ]);
          expect(agentOutput).not.toMatch(/privateKey|clientSecret|accessToken|password/iu);
          expect(deployment).toMatchObject({
            workspaceId,
            projectIds: [projectId],
            imageDigest: qaEnv.AWP_RUNTIME_IMAGE_DIGEST,
            identityPolicyRef: workspace.session.policyRef,
            connectorBindings: [],
          });
          const counts = async () =>
            await fixture.source.query(
              "SELECT (SELECT count(*)::int FROM runtime_configuration_revisions WHERE workspace_id=$1) AS configs,(SELECT count(*)::int FROM pilot_record_revisions WHERE workspace_id=$1 AND kind='DEPLOYMENT') AS deployments",
              [workspaceId],
            );
          expect(await counts()).toEqual([{ configs: 9, deployments: 1 }]);
          const agents = (await fixture.source.query(
            "SELECT id,kind FROM identities WHERE issuer='urn:awp:bootstrap' AND subject='dev-qa-agent'",
          )) as { id: string; kind: string }[];
          expect(agents).toHaveLength(1);
          expect(agents[0]?.kind).toBe("SERVICE");
          const principalId = agents[0]!.id;
          expect(agentConfig[0]?.servicePrincipalId).toBe(principalId);
          const grants = async () =>
            await fixture.source.query(
              "SELECT (SELECT count(*)::int FROM workspace_memberships WHERE principal_id=$1) AS memberships,(SELECT count(*)::int FROM role_assignments WHERE principal_id=$1) AS roles,(SELECT count(*)::int FROM project_entitlements WHERE principal_id=$1) AS entitlements,(SELECT count(*)::int FROM project_entitlement_revisions WHERE principal_id=$1) AS revisions,(SELECT count(*)::int FROM platform_role_assignments WHERE principal_id=$1) AS platform_roles,(SELECT count(*)::int FROM audit_events WHERE action='runtime-bootstrap.qa-grants.create' AND project_id=$2) AS grant_audits",
              [principalId, projectId],
            );
          expect(await grants()).toEqual([
            {
              memberships: 1,
              roles: 1,
              entitlements: 1,
              revisions: 1,
              platform_roles: 0,
              grant_audits: 1,
            },
          ]);
          const access = new TypeOrmScopedAccessRepository(fixture.source);
          const at = new Date();
          const scope = { kind: "PROJECT" as const, workspaceId, projectId };
          const actor = { kind: "SERVICE" as const, principalId, serviceKey: "dev-qa-agent" };
          const facts = await access.authorizationFacts(scope, principalId, at);
          const policy = new DenyByDefaultAuthorizationPolicy();
          const decide = (
            permission: string,
            classification: "INTERNAL" | "RESTRICTED" = "INTERNAL",
          ) =>
            policy.decide({
              context: { scope, actor, correlationId: "test", causationId: "test" },
              permission,
              resourceClassification: defaultClassificationCatalog.reference(classification),
              facts,
              at,
            });
          expect(decide("work-item.read").allowed).toBe(true);
          expect(decide("work-item.read", "RESTRICTED").allowed).toBe(false);
          for (const permission of [
            "work-item.write",
            "qa.evidence.sign",
            "project.metadata.update",
            "project.suspend",
            "access.manage",
          ])
            expect(decide(permission).allowed).toBe(false);
          const otherScope = { ...scope, projectId: randomUUID() };
          const otherFacts = await access.authorizationFacts(otherScope, principalId, at);
          expect(
            policy.decide({
              context: { scope: otherScope, actor, correlationId: "test", causationId: "test" },
              permission: "work-item.read",
              resourceClassification: defaultClassificationCatalog.reference("INTERNAL"),
              facts: otherFacts,
              at,
            }).allowed,
          ).toBe(false);
          const rows = (await fixture.source.query(
            "SELECT kind,semantic_body FROM runtime_configuration_revisions WHERE workspace_id=$1",
            [workspaceId],
          )) as { kind: string; semantic_body: { ref: unknown; document: unknown } }[];
          expect(new Set(rows.map((row) => row.kind)).size).toBe(9);
          for (const policy of generated.policies) {
            const row = rows.find((item) => item.kind === policy.kind);
            expect(row?.semantic_body.ref).toEqual(policy.ref);
            expect(row?.semantic_body.document).toEqual(policy.document);
          }
          expect(
            rows.find((row) => row.kind === "IDENTITY_POLICY")?.semantic_body.document,
          ).toEqual(workspaceIdentityPolicyDocument(workspace));
          expect(await publishGeneratedDevRuntime(fixture.source, qaEnv)).toEqual(deployment);
          expect(await counts()).toEqual([{ configs: 9, deployments: 1 }]);
          expect(await grants()).toEqual([
            {
              memberships: 1,
              roles: 1,
              entitlements: 1,
              revisions: 1,
              platform_roles: 0,
              grant_audits: 1,
            },
          ]);
          const nextEnv = { ...qaEnv, AWP_RUNTIME_IMAGE_DIGEST: `sha256:${"b".repeat(64)}` };
          log.mockClear();
          await expect(
            publishGeneratedDevRuntime(fixture.source, { ...qaEnv, AWP_RUNTIME_IMAGE_DIGEST: "" }),
          ).rejects.toThrow("DEV_RUNTIME_BOOTSTRAP_IMAGE_DIGEST_REQUIRED");
          expect(await counts()).toEqual([{ configs: 9, deployments: 1 }]);
          expect(log).not.toHaveBeenCalled();
          const nextDeployment = await publishGeneratedDevRuntime(fixture.source, nextEnv);
          expect(nextDeployment).toEqual({
            ...deployment,
            version: 2,
            imageDigest: nextEnv.AWP_RUNTIME_IMAGE_DIGEST,
          });
          expect(
            await loadDevQaDeployment(
              fixture.source,
              { workspaceId, projectId },
              nextEnv.AWP_RUNTIME_IMAGE_DIGEST,
              nextEnv,
            ),
          ).toEqual(nextDeployment);
          await expect(
            loadDevQaDeployment(
              fixture.source,
              { workspaceId, projectId },
              qaEnv.AWP_RUNTIME_IMAGE_DIGEST,
              qaEnv,
            ),
          ).rejects.toThrow("CORPORATE_QA_DEPLOYMENT_NOT_FOUND");
          expect(await counts()).toEqual([{ configs: 9, deployments: 2 }]);
          expect(await grants()).toEqual([
            {
              memberships: 1,
              roles: 1,
              entitlements: 1,
              revisions: 1,
              platform_roles: 0,
              grant_audits: 1,
            },
          ]);
          const nextLines = log.mock.calls.map(([value]) => String(value));
          expect(nextLines).toContain(`AWP_DEPLOYMENT_CONFIG=${JSON.stringify(nextDeployment)}`);
          const nextHash = pilotContentHash(nextDeployment);
          expect(nextLines).toContain(`deploymentPolicyHash=${nextHash}`);
          for (const key of ["CORPORATE_QA_CONFIG", "CORPORATE_AGENT_CONFIG"]) {
            const output = nextLines.find((line) => line.startsWith(`${key}=`));
            expect(output).toBeDefined();
            expect(JSON.parse(output!.slice(key.length + 1)) as unknown).toMatchObject({
              deploymentPolicyHash: nextHash,
            });
          }
          expect(await publishGeneratedDevRuntime(fixture.source, nextEnv)).toEqual(nextDeployment);
          expect(await counts()).toEqual([{ configs: 9, deployments: 2 }]);
          expect(await publishGeneratedDevRuntime(fixture.source, qaEnv)).toEqual({
            ...deployment,
            version: 3,
          });
          expect(await publishGeneratedDevRuntime(fixture.source, qaEnv)).toEqual({
            ...deployment,
            version: 3,
          });
          expect(await counts()).toEqual([{ configs: 9, deployments: 3 }]);
          log.mockClear();
          await expect(
            publishGeneratedDevRuntime(fixture.source, {
              ...nextEnv,
              AWP_DEV_BOOTSTRAP_SSO_CIDRS: "192.0.2.2/32",
            }),
          ).rejects.toThrow("DEV_RUNTIME_BOOTSTRAP_CONFLICT");
          expect(log).not.toHaveBeenCalled();
          await expect(
            publishGeneratedDevRuntime(fixture.source, {
              ...qaEnv,
              AWP_QA_WITHOUT_PROVIDERS_DEV: "false",
            }),
          ).rejects.toThrow("DEV_RUNTIME_BOOTSTRAP_ENVIRONMENT_DENIED");
          expect(log).not.toHaveBeenCalled();
          expect(await counts()).toEqual([{ configs: 9, deployments: 3 }]);
          const changed = {
            ...workspace,
            tokens: { ...workspace.tokens, audience: "changed-audience" },
          };
          writeFileSync(
            path,
            JSON.stringify({
              ...changed,
              session: {
                ...changed.session,
                policyRef: {
                  ...workspace.session.policyRef,
                  contentHash: pilotContentHash(workspaceIdentityPolicyDocument(changed)),
                },
              },
            }),
          );
          await expect(publishGeneratedDevRuntime(fixture.source, nextEnv)).rejects.toThrow(
            "DEV_RUNTIME_BOOTSTRAP_IDENTITY_POLICY_CONFLICT",
          );
          expect(await counts()).toEqual([{ configs: 9, deployments: 3 }]);
          writeFileSync(path, JSON.stringify(workspace));
          await fixture.source.query(
            "UPDATE role_assignments SET revoked_at=clock_timestamp(),row_version=row_version+1 WHERE principal_id=$1",
            [principalId],
          );
          await expect(publishGeneratedDevRuntime(fixture.source, nextEnv)).rejects.toThrow(
            "DEV_RUNTIME_BOOTSTRAP_QA_GRANTS_CONFLICT",
          );
          expect(await grants()).toEqual([
            {
              memberships: 1,
              roles: 1,
              entitlements: 1,
              revisions: 1,
              platform_roles: 0,
              grant_audits: 1,
            },
          ]);
          const revoked = (await fixture.source.query(
            "SELECT revoked_at FROM role_assignments WHERE principal_id=$1",
            [principalId],
          )) as { revoked_at: Date | null }[];
          expect(revoked[0]?.revoked_at).not.toBeNull();
        } finally {
          log.mockRestore();
          rmSync(directory, { recursive: true, force: true });
          await stopUs3DatabaseFixture(fixture);
        }
      },
      120_000,
    );
    it.each(POSTGRES_TEST_IMAGES)(
      "publishes, replays, rejects conflicts and rolls back on %s",
      async (image) => {
        const f = await startUs3DatabaseFixture({ postgresImage: image });
        try {
          const actor = randomUUID();
          await f.source.query(
            "INSERT INTO identities(id,issuer,subject,kind,display_name) VALUES($1,'urn:bootstrap:test',$2,'SERVICE','bootstrap')",
            [actor, randomUUID()],
          );
          const value = bundle(f.workspaceId, f.projectId, actor);
          const put = (input: unknown, environment = env) =>
            publishDevRuntimeBundle(f.source, input, environment);
          await put(value);
          const counts = async () =>
            await f.source.query(
              "SELECT (SELECT count(*)::int FROM runtime_configuration_revisions) AS configs,(SELECT count(*)::int FROM pilot_record_revisions WHERE kind='DEPLOYMENT') AS deployments,(SELECT count(*)::int FROM audit_events WHERE action IN ('runtime-config.bootstrap','runtime-deployment.bootstrap')) AS audits",
            );
          const before = await counts();
          expect(before).toEqual([{ configs: 12, deployments: 1, audits: 13 }]);
          expect(
            await f.source.query("SELECT kind FROM identities WHERE issuer=$1 AND subject=$2", [
              "urn:awp:bootstrap",
              "dev-runtime-configuration",
            ]),
          ).toEqual([{ kind: "SERVICE" }]);
          expect(
            await f.source.query("SELECT count(*)::int AS n FROM audit_events WHERE action=$1", [
              "runtime-bootstrap.identity.create",
            ]),
          ).toEqual([{ n: 1 }]);
          const qaIdentities = () =>
            f.source.query("SELECT id,kind FROM identities WHERE issuer=$1 AND subject=$2", [
              "urn:awp:bootstrap",
              "dev-qa-agent",
            ]);
          expect(await qaIdentities()).toEqual([]);
          await put(value);
          expect(await counts()).toEqual(before);
          const directory = mkdtempSync(join(tmpdir(), "awp-qa-identity-"));
          try {
            const path = join(directory, "workspace.json");
            writeFileSync(path, readFileSync("infra/deploy/workspace.config.example.json"));
            const workspace = finalizeWorkspaceIdentityPolicy(
              loadWorkspaceInstallationConfig({ AWP_WORKSPACE_CONFIG_PATH: path }),
            );
            writeFileSync(path, JSON.stringify(workspace));
            const qaEnv = {
              ...env,
              AWP_QA_WITHOUT_PROVIDERS_DEV: "true",
              AWP_WORKSPACE_CONFIG_PATH: path,
            };
            const qaValue = bundle(f.workspaceId, f.projectId, actor);
            qaValue.configurations.splice(9);
            qaValue.deploymentPolicy.connectorBindings = [];
            qaValue.configurations[1]!.publication.ref = workspace.session.policyRef;
            qaValue.deploymentPolicy.identityPolicyRef = workspace.session.policyRef;
            await expect(put(qaValue)).rejects.toThrow("DEV_RUNTIME_BOOTSTRAP_INVALID");
            await put(qaValue, qaEnv);
            const qaIdentity = await qaIdentities();
            expect(qaIdentity).toEqual([{ id: expect.any(String), kind: "SERVICE" }]);
            const qaCounts = await counts();
            const replay = structuredClone(qaValue);
            replay.configurations[1]!.publication.correlationId = randomUUID();
            await put(replay, qaEnv);
            expect(await qaIdentities()).toEqual(qaIdentity);
            expect(await counts()).toEqual(qaCounts);
            const stored = (await f.source.query(
              "SELECT semantic_body FROM runtime_configuration_revisions WHERE workspace_id=$1 AND configuration_id=$2 AND version=$3",
              [f.workspaceId, workspace.session.policyRef.id, workspace.session.policyRef.version],
            )) as { semantic_body: { document: unknown } }[];
            expect(stored[0]?.semantic_body.document).toEqual(
              workspaceIdentityPolicyDocument(workspace),
            );
            expect(pilotContentHash(stored[0]?.semantic_body.document)).toBe(
              workspace.session.policyRef.contentHash,
            );
            const mismatch = structuredClone(qaValue);
            mismatch.deploymentPolicy.identityPolicyRef = value.deploymentPolicy.identityPolicyRef;
            await expect(put(mismatch, qaEnv)).rejects.toThrow(
              "DEV_RUNTIME_BOOTSTRAP_IDENTITY_POLICY_MISMATCH",
            );
            const changedWorkspace = {
              ...workspace,
              tokens: { ...workspace.tokens, audience: "changed-audience" },
            };
            const conflictRef = {
              ...workspace.session.policyRef,
              contentHash: pilotContentHash(workspaceIdentityPolicyDocument(changedWorkspace)),
            };
            writeFileSync(
              path,
              JSON.stringify({
                ...changedWorkspace,
                session: { ...workspace.session, policyRef: conflictRef },
              }),
            );
            const conflict = structuredClone(qaValue);
            conflict.configurations[1]!.publication.ref = conflictRef;
            conflict.deploymentPolicy.identityPolicyRef = conflictRef;
            await expect(put(conflict, qaEnv)).rejects.toThrow(
              "DEV_RUNTIME_BOOTSTRAP_IDENTITY_POLICY_CONFLICT",
            );
            expect(await counts()).toEqual(qaCounts);
          } finally {
            rmSync(directory, { recursive: true, force: true });
          }
          expect(
            await f.source.query("SELECT count(*)::int AS n FROM audit_events WHERE action=$1", [
              "runtime-bootstrap.qa-identity.create",
            ]),
          ).toEqual([{ n: 1 }]);
          const changed = structuredClone(value);
          changed.configurations[0]!.publication.correlationId = randomUUID();
          await expect(put(changed)).rejects.toThrow("RUNTIME_CONFIGURATION_CONFLICT");
          const afterQa = await counts();
          const invalid = bundle(f.workspaceId, f.projectId, actor);
          invalid.configurations[11]!.publication.document.setting = "tampered";
          await expect(put(invalid)).rejects.toThrow();
          expect(await counts()).toEqual(afterQa);
          await expect(
            put(value, { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "prod" }),
          ).rejects.toThrow("DEV_RUNTIME_BOOTSTRAP_ENVIRONMENT_DENIED");
          await expect(
            put(value, { AWP_ENVIRONMENT: "PLATFORM_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" }),
          ).rejects.toThrow("DEV_RUNTIME_BOOTSTRAP_ENVIRONMENT_DENIED");
          expect(await counts()).toEqual(afterQa);
        } finally {
          await stopUs3DatabaseFixture(f);
        }
      },
      360000,
    );
  },
);
