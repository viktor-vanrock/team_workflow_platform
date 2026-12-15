import "../../../apps/api/node_modules/reflect-metadata/Reflect.js";

import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { startCorporateQaHost } from "../../../apps/api/src/corporate-host.ts";
import * as corporateMain from "../../../apps/api/src/corporate-main.ts";
import * as agentConfig from "../../../apps/api/src/extensions/corporate-agent-config.ts";
import * as qaConfig from "../../../apps/api/src/extensions/corporate-qa-config.ts";
import * as apiMain from "../../../apps/api/src/main.ts";
import {
  type ExactRevisionRef,
  executeProjectEffect,
  INPUT_REQUIREMENTS_008,
  pilotContentHash,
  type PilotEffectContext,
  type PilotFenceSnapshot,
  type PilotRecord,
  StaticProjectEffectGuard,
} from "../../../packages/platform-core/src/index.ts";
import {
  PilotRepository,
  type RuntimeConfigurationKind,
  type RuntimeConfigurationPublication,
  RuntimeConfigurationRepository,
} from "../../../packages/platform-persistence-typeorm/src/index.ts";
import * as runtime from "../../../packages/runtime-composition/src/index.ts";
import { runtimePersistence } from "../../../packages/runtime-composition/src/pilot/composition.ts";
import { parseDeploymentPolicy } from "../../../packages/runtime-composition/src/pilot/deployment-config.ts";
import { PilotEffectGuard } from "../../../packages/runtime-composition/src/pilot/effect-guard.ts";
import { PinnedNetworkTransport } from "../../../packages/runtime-composition/src/pilot/network-policy.ts";
import {
  createPublishedDeploymentStartup,
  PublishedDeploymentReferences,
} from "../../../packages/runtime-composition/src/pilot/published-deployment-references.ts";
import { PilotReadinessQuery } from "../../../packages/runtime-composition/src/pilot/readiness-query.ts";
import type { DeploymentStartup } from "../../../packages/runtime-composition/src/pilot/startup.ts";
import {
  devBootstrapJiraEndpoint,
  devBootstrapVaultEndpoint,
} from "../../../tools/deploy/dev-bootstrap-network.mts";
import { publishDevJiraProjectBinding } from "../../../tools/deploy/dev-jira-binding.mts";
import { publishDevJiraNetworkPolicy } from "../../../tools/deploy/dev-jira-network-bootstrap.mts";
import { publishDevJiraConfiguration } from "../../../tools/deploy/dev-jira-publication.mts";
import { publishGeneratedDevRuntime } from "../../../tools/deploy/dev-runtime-bootstrap.mts";
import {
  startUs3DatabaseFixture,
  stopUs3DatabaseFixture,
  us3Actor,
} from "../../support/002-us3-database.ts";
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
      hostname === "tasks.sberdevices.ru"
        ? [{ address: "10.135.255.197", family: 4 }]
        : hostname === "vault.dev.sberdevices.ru"
          ? [{ address: "172.18.0.143", family: 4 }]
          : await original.lookup(hostname, options),
  };
});

const pin = (id: string, document: unknown): ExactRevisionRef => ({
  id,
  version: 1,
  contentHash: pilotContentHash(document) as ExactRevisionRef["contentHash"],
});
async function fixture(
  image: string,
  withoutProviders = false,
  disabledDevTelemetry = false,
  withJira = false,
) {
  const persistence = runtimePersistence("qa-jira-gitlab-mattermost-test");
  const f = await startUs3DatabaseFixture({
    postgresImage: image,
    ...(withoutProviders
      ? { entities: persistence.entities, migrations: persistence.migrations }
      : {}),
  });
  try {
    const workspaceId = withoutProviders ? runtime.devQaWorkspaceId : f.workspaceId;
    const projectId = withoutProviders ? runtime.devQaProjectId : f.projectId;
    if (withoutProviders) {
      await f.source.query(
        "INSERT INTO workspaces(id,key,name,state) VALUES($1,'startup-dev','QA','ACTIVE')",
        [workspaceId],
      );
      await f.source.query(
        "INSERT INTO projects(id,workspace_id,key,name,state,classification_key) VALUES($1,$2,'startup-dev','QA','ACTIVE','INTERNAL')",
        [projectId, workspaceId],
      );
      await f.source.query(
        "INSERT INTO identities(id,issuer,subject,kind,display_name) VALUES($1,'urn:awp:bootstrap','dev-qa-agent','SERVICE','Dev QA agent')",
        [randomUUID()],
      );
    }
    const otherProject = randomUUID();
    if (!withoutProviders)
      await f.source.query(
        "INSERT INTO projects(id,workspace_id,key,name,state,classification_key) VALUES($1,$2,'startup-second','Second','ACTIVE','INTERNAL')",
        [otherProject, workspaceId],
      );
    const projectIds = withoutProviders ? [projectId] : [projectId, otherProject];
    const scope = { workspaceId, projectIds };
    const publications: RuntimeConfigurationPublication[] = [];
    const repository = new RuntimeConfigurationRepository();
    const publish = async (
      kind: RuntimeConfigurationKind,
      document: Record<string, unknown>,
      id = randomUUID(),
    ) => {
      const value = {
        schemaVersion: 1 as const,
        ...scope,
        kind,
        ref: pin(id, document),
        document: document as RuntimeConfigurationPublication["document"],
        publishedBy: us3Actor.principalId,
        publishedAt: new Date(Date.now() - 1000).toISOString(),
        validUntil: new Date(Date.now() + 600_000).toISOString(),
        correlationId: randomUUID(),
      };
      await f.source.transaction((manager) => repository.publish(manager, value, 0));
      publications.push(value);
      return value.ref;
    };
    const endpoints = [
      {
        purpose: "identity",
        url: "https://identity.example.test/oidc",
        allowedOrigin: "https://identity.example.test",
      },
      {
        purpose: "browser",
        url: "https://web.example.test",
        allowedOrigin: "https://web.example.test",
      },
      {
        purpose: "callback",
        url: "https://web.example.test/api/v1/auth/callback",
        allowedOrigin: "https://web.example.test",
      },
    ];
    const connectorBindings = [];
    let bootstrapEnv: NodeJS.ProcessEnv | undefined;
    if (withJira) {
      const directory = mkdtempSync(join(tmpdir(), "qa-startup-jira-"));
      try {
        const original = runtime.loadWorkspaceInstallationConfig({
          AWP_WORKSPACE_CONFIG_PATH: "infra/deploy/workspace.config.example.json",
        });
        const issuer = "https://sso.sberdevices.ru/realms/sberdevices";
        const browser = "https://workflow-platform.dev.sberdevices.ru";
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
        const workspace = runtime.finalizeWorkspaceIdentityPolicy({
          ...original,
          tokens: {
            ...original.tokens,
            issuer,
            jwksUri: `${issuer}/protocol/openid-connect/certs`,
          },
          session: {
            ...original.session,
            browserOrigin: browser,
            callbackUrl: `${browser}/api/v1/auth/callback`,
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
        const workspacePath = join(directory, "workspace.json");
        writeFileSync(workspacePath, JSON.stringify(workspace));
        bootstrapEnv = {
          AWP_ENVIRONMENT: "NON_PROD",
          AWP_SUPERADMIN_ENVIRONMENT: "dev",
          AWP_QA_WITHOUT_PROVIDERS_DEV: "true",
          AWP_WORKSPACE_CONFIG_PATH: workspacePath,
          AWP_DEV_BOOTSTRAP_SSO_CIDRS: "192.0.2.1/32",
          AWP_DEV_BOOTSTRAP_VAULT_CIDRS: "172.18.0.143/32",
          AWP_RUNTIME_IMAGE_DIGEST: `sha256:${"b".repeat(64)}`,
        };
        await publishDevJiraNetworkPolicy(f.source, bootstrapEnv);
        const published = await publishDevJiraConfiguration(f.source, bootstrapEnv);
        const jira = await publishDevJiraProjectBinding(f.source, bootstrapEnv, published);
        await seedDevPilotFixture(f.source, bootstrapEnv, jira.integrationBindingRef);
        await publishGeneratedDevRuntime(f.source, bootstrapEnv, jira);
        connectorBindings.push({ provider: "jira", ref: jira.ref });
        endpoints.push(
          {
            purpose: "jira",
            url: "https://tasks.sberdevices.ru",
            allowedOrigin: "https://tasks.sberdevices.ru",
          },
          {
            purpose: "vault",
            url: "https://vault.dev.sberdevices.ru/v1/auth/advosd/login",
            allowedOrigin: "https://vault.dev.sberdevices.ru",
          },
        );
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
    for (const provider of withoutProviders ? [] : ["jira", "gitlab", "mattermost"]) {
      const endpoint = `https://${provider}.example.test`;
      endpoints.push({ purpose: provider, url: endpoint, allowedOrigin: endpoint });
      const projects = [];
      for (const projectId of projectIds) {
        const connectorKey = `connector-${provider}`;
        const connection = { connectorKey, baseUrl: endpoint };
        const connectionRef = pin(randomUUID(), connection);
        const profile = {
          connectorKey,
          connectionRef,
          capabilityConfigurations: [
            {
              capabilityKey: provider,
              exactContractVersion: "1.0.0",
              environmentScopes: ["NON_PROD"],
            },
          ],
        };
        const profileRef = pin(randomUUID(), profile);
        const binding = {
          entries: [
            {
              profileRef,
              capabilityKey: provider,
              exactContractVersion: "1.0.0",
              environmentScope: "NON_PROD",
            },
          ],
        };
        const integrationBindingRef = pin(randomUUID(), binding);
        for (const [table, ref, content] of [
          ["connection", connectionRef, connection],
          ["connector_profile", profileRef, profile],
          ["project_integration_binding", integrationBindingRef, binding],
        ] as const) {
          const scoped = table === "project_integration_binding";
          await f.source.query(
            `INSERT INTO ${table}_headers(id,workspace_id,key,current_published_version${scoped ? ",project_id" : ""}) VALUES($1,$2,$3,1${scoped ? ",$4" : ""})`,
            [ref.id, f.workspaceId, randomUUID(), ...(scoped ? [projectId] : [])],
          );
          await f.source.query(
            `INSERT INTO ${table}_revisions(id,workspace_id,header_id,version,status,content,content_hash,created_at${scoped ? ",project_id" : ""}) VALUES($1,$2,$3,1,'PUBLISHED',$4,$5,now()${scoped ? ",$6" : ""})`,
            [
              randomUUID(),
              f.workspaceId,
              ref.id,
              content,
              ref.contentHash,
              ...(scoped ? [projectId] : []),
            ],
          );
        }
        projects.push({
          projectId,
          connectorKey,
          endpoint,
          integrationBindingRef,
          profileRef,
          connectionRef,
        });
      }
      connectorBindings.push({
        provider,
        ref: await publish("CONNECTOR_BINDING", { provider, projects }),
      });
    }
    const inputId = randomUUID();
    const listFields = new Set([
      "projectRefs",
      "channelRefs",
      "secretRefs",
      "origins",
      "callbackRoutes",
      "humanRefs",
      "sourceRefs",
    ]);
    // Controlled reviewed metadata exercises validation; it is not a corporate C1 attestation.
    const entries = Object.entries(INPUT_REQUIREMENTS_008).map(([id, fields]) => {
      const metadata: Record<string, unknown> = Object.fromEntries(
        fields.map((field) => [
          field,
          listFields.has(field) ? ["urn:approved:reference"] : "urn:approved:reference",
        ]),
      );
      if (id === "IN-02")
        metadata.providers = ["JIRA", "GITLAB", "MATTERMOST"].map((type) => ({
          type,
          edition: "controlled",
          version: "1.0",
          apiDialect: "controlled-v1",
          authStrategy: "controlled",
          documentRef: "urn:approved:doc",
          permissionsRef: "urn:approved:permissions",
        }));
      if (id === "IN-03") metadata.issuer = "https://identity.example.test/oidc";
      if (id === "IN-07") metadata.artifactMode = "GITLAB_ONLY";
      if (id === "IN-08") metadata.backupMethod = "LOGICAL";
      const entry = {
        id,
        version: 1,
        ...scope,
        synthetic: false,
        status: "ACCEPTED",
        suppliedBy: us3Actor.principalId,
        reviewedBy: us3Actor.principalId,
        reviewedAt: new Date(Date.now() - 2000).toISOString(),
        evidenceRef: "urn:approved:evidence",
        metadata,
      };
      return { ...entry, contentHash: pilotContentHash(entry) };
    });
    const input = {
      schemaVersion: 1,
      id: inputId,
      version: 1,
      profile: "integration",
      scope,
      entries,
    };
    const policyRefs: Record<string, ExactRevisionRef> = {
      inputPackageRef: await publish(
        "INPUT_PACKAGE",
        disabledDevTelemetry
          ? {
              schemaVersion: 1,
              id: inputId,
              version: 1,
              profile: "integration",
              scope,
              status: "NOT_REVIEWED_DEV",
            }
          : input,
        inputId,
      ),
    };
    if (withoutProviders) {
      endpoints[0] = {
        purpose: "identity",
        url: "https://10.42.0.1/oidc",
        allowedOrigin: "https://10.42.0.1",
      };
      if (!disabledDevTelemetry)
        endpoints.push({
          purpose: "telemetry",
          url: "https://10.42.0.2/v1/traces",
          allowedOrigin: "https://10.42.0.2",
        });
    }
    const workspace = runtime.loadWorkspaceInstallationConfig({
      AWP_WORKSPACE_CONFIG_PATH: "infra/deploy/workspace.config.example.json",
    });
    const identityWorkspace = {
      ...workspace,
      tokens: { ...workspace.tokens, issuer: "https://10.42.0.1/oidc", audience: "awp-api" },
      session: {
        ...workspace.session,
        browserOrigin: "https://web.example.test",
        callbackUrl: "https://web.example.test/api/v1/auth/callback",
      },
    };
    for (const [key, kind] of Object.entries({
      identityPolicyRef: "IDENTITY_POLICY",
      secretResolverPolicyRef: "SECRET_RESOLVER_POLICY",
      signingPolicyRef: "SIGNING_POLICY",
      telemetryPolicyRef: "TELEMETRY_POLICY",
      artifactPolicyRef: "ARTIFACT_POLICY",
      modelPolicyRef: "MODEL_POLICY",
      recoveryPolicyRef: "RECOVERY_POLICY",
    } as const))
      policyRefs[key] = await publish(
        kind,
        withoutProviders && kind === "IDENTITY_POLICY"
          ? runtime.workspaceIdentityPolicyDocument(identityWorkspace)
          : withoutProviders && kind === "TELEMETRY_POLICY"
            ? disabledDevTelemetry
              ? { mode: "CORPORATE", export: "DISABLED_DEV" }
              : {
                  mode: "CORPORATE",
                  collectorOrigin: "https://10.42.0.2",
                  deadlineMs: 1000,
                  exportIntervalMs: 2000,
                  maximumQueueSize: 16,
                  maximumBatchSize: 1,
                  freshnessMs: 4000,
                }
            : { mode: "CORPORATE", dialect: "controlled" },
      );
    const networkBody = {
      mode: "CORPORATE" as const,
      validUntil: new Date(Date.now() + 600_000).toISOString(),
      deadlineMs: 1000,
      maximumRequestBytes: 4096,
      maximumResponseBytes: 4096,
      endpoints: [
        ...endpoints
          .filter(
            (value) =>
              !["browser", "callback", ...(withJira ? ["jira", "vault"] : [])].includes(
                value.purpose,
              ),
          )
          .map((value) => ({
            origin: value.allowedOrigin,
            addressRanges: ["10.42.0.0/24"],
            routes: [
              {
                path: new URL(value.url).pathname,
                match: "EXACT" as const,
                methods: [value.purpose === "telemetry" ? "POST" : "GET"],
                queryKeys: [],
              },
              ...(value.purpose === "telemetry"
                ? [
                    {
                      path: "/v1/metrics",
                      match: "EXACT" as const,
                      methods: ["POST"],
                      queryKeys: [],
                    },
                  ]
                : []),
            ],
          })),
        ...(bootstrapEnv
          ? [devBootstrapJiraEndpoint(), devBootstrapVaultEndpoint(bootstrapEnv)]
          : []),
      ],
    };
    const networkRef = await publish("NETWORK_POLICY", networkBody);
    const policy = parseDeploymentPolicy(
      {
        schemaVersion: 1,
        deploymentId: randomUUID(),
        version: 1,
        deploymentProfile: "integration",
        runtimeProfile: "non-local",
        environmentScope: "NON_PROD",
        compositionKey: "qa-jira-gitlab-mattermost-test",
        ...scope,
        imageDigest: `sha256:${"a".repeat(64)}`,
        artifactMode: "GITLAB_ONLY",
        ...policyRefs,
        networkPolicyRef: networkRef,
        connectorBindings,
        endpoints,
      },
      withoutProviders
        ? {
            component: "api",
            env: {
              AWP_ENVIRONMENT: "NON_PROD",
              AWP_QA_WITHOUT_PROVIDERS_DEV: "true",
              AWP_SUPERADMIN_ENVIRONMENT: "dev",
            },
          }
        : {},
    );
    return {
      ...f,
      workspaceId,
      projectId,
      policy,
      publications,
      publish,
      input,
      networkBody,
      networkRef,
      repository,
    };
  } catch (error) {
    await stopUs3DatabaseFixture(f);
    throw error;
  }
}

describe.runIf(process.env.AWP_RUN_CONTAINER_TESTS === "true")(
  "008 startup with published references",
  () => {
    it.each(POSTGRES_TEST_IMAGES)(
      "loads all Projects, renews real leases and denies a revoked policy on %s",
      async (image) => {
        const f = await fixture(image);
        const runtimes: DeploymentStartup[] = [];
        try {
          const references = new PublishedDeploymentReferences(f.source, f.policy, 5000);
          expect(
            (await references.load(f.policy, new AbortController().signal)).publications,
          ).toHaveLength(12);
          let deploymentRef: ExactRevisionRef | undefined;
          for (const projectId of f.policy.projectIds) {
            const readiness = await f.source.transaction((manager) =>
              references.current(
                manager,
                { workspaceId: f.workspaceId, projectId },
                f.policy.inputPackageRef,
              ),
            );
            expect(readiness.entries).toHaveLength(12);
            expect(readiness.entries.every((value) => value.status === "PASS")).toBe(true);
            const value = {
              schemaVersion: 1 as const,
              kind: "DEPLOYMENT" as const,
              id: f.policy.deploymentId,
              version: 1,
              workspaceId: f.workspaceId,
              projectId,
              actorRef: us3Actor.principalId,
              correlationId: randomUUID(),
              createdAt: new Date().toISOString(),
              body: f.policy,
            };
            await new PilotRepository(f.source).publish(
              { ...value, contentHash: pilotContentHash(value) } as unknown as PilotRecord,
              0,
            );
            if (projectId === f.projectId) deploymentRef = pin(value.id, value);
          }
          for (const component of ["api", "worker"] as const) {
            const runtime = createPublishedDeploymentStartup(f.source, {
              policy: f.policy,
              component,
              instanceId: randomUUID(),
              imageDigest: f.policy.imageDigest,
              leaseMs: 30_000,
              validationDeadlineMs: 5000,
              network: new PinnedNetworkTransport(
                { ...f.networkBody, ref: f.networkRef },
                { resolve: async () => ["10.42.0.1"] },
              ),
              requests: f.policy.endpoints
                .filter((value) => !["browser", "callback"].includes(value.purpose))
                .map((value) => ({ ...value, method: "GET" })),
              browser: {
                origin: "https://web.example.test",
                callbackUrl: "https://web.example.test/api/v1/auth/callback",
                identityPolicyRef: f.policy.identityPolicyRef,
              },
            });
            runtimes.push(runtime);
            await runtime.start();
          }
          const api = runtimes[0]!;
          expect(await api.readiness()).toEqual({ ready: true, reasonCode: "READY" });
          await api.refresh();
          expect(
            await f.source.query(
              "SELECT row_version FROM pilot_runtime_registrations WHERE instance_id=$1",
              [api.instanceId],
            ),
          ).toEqual([{ row_version: "2" }]);
          const scope = { workspaceId: f.workspaceId, projectId: f.projectId };
          const worker = runtimes[1]!;
          const readiness = await new PilotReadinessQuery(f.source, references, {
            isCurrent: async () => false,
          }).readiness(
            { ...scope, authorize: async () => ({ classificationCeiling: "CONFIDENTIAL" }) },
            f.policy.deploymentId,
          );
          expect(readiness.inputs.entries).toHaveLength(12);
          expect(readiness.gateReady).toBe(false);
          expect(readiness.corporateGatesReady).toBe(false);
          const context: PilotEffectContext = {
            principalId: us3Actor.principalId,
            purpose: "SANDBOX_CONFORMANCE",
            deploymentRef: deploymentRef!,
            fenceRef: pin(randomUUID(), {}),
            cohortRef: pin(randomUUID(), {}),
          };
          const fence: PilotFenceSnapshot = {
            ...scope,
            mode: "SANDBOX_CONFORMANCE",
            deploymentRef: deploymentRef!,
            fenceRef: context.fenceRef,
            cohortRef: context.cohortRef,
            projectIds: f.policy.projectIds,
            principalIds: [us3Actor.principalId],
            environment: "NON_PROD",
            startsAt: new Date(Date.now() - 60_000).toISOString(),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            revoked: false,
            runtimeInstanceId: worker.instanceId,
          };
          const guard = new PilotEffectGuard(
            new StaticProjectEffectGuard({
              ...scope,
              operationalState: "ACTIVE",
              onboardingVersion: 1,
            }),
            { current: async () => fence, authorize: async () => true },
            worker.instanceId,
            Date.now,
            worker,
          );
          let effects = 0;
          const send = () => executeProjectEffect(guard, scope, 1, async () => ++effects, context);
          await send();
          expect(effects).toBe(1);
          const query = vi.spyOn(f.source, "transaction");
          await expect(
            references.assertCurrent({ ...f.policy, version: 2 }, new AbortController().signal),
          ).rejects.toThrow("DEPLOYMENT_INPUT_UNAVAILABLE");
          await expect(references.assertCurrent(f.policy, AbortSignal.abort())).rejects.toThrow(
            "DEPLOYMENT_INPUT_UNAVAILABLE",
          );
          expect(query).not.toHaveBeenCalled();
          query.mockRestore();
          await f.source.transaction((manager) =>
            f.repository.revoke(
              manager,
              {
                workspaceId: f.workspaceId,
                ref: f.policy.signingPolicyRef,
                actorRef: us3Actor.principalId,
                correlationId: randomUUID(),
              },
              1,
            ),
          );
          await expect(send()).rejects.toThrow("DEPLOYMENT_INPUT_UNAVAILABLE");
          expect(effects).toBe(1);
          expect(await api.readiness()).toEqual({
            ready: false,
            reasonCode: "DEPLOYMENT_INPUT_UNAVAILABLE",
          });
          await expect(api.refresh()).rejects.toThrow("DEPLOYMENT_INPUT_UNAVAILABLE");
          expect(await api.readiness()).toEqual({
            ready: false,
            reasonCode: "DEPLOYMENT_RUNTIME_STOPPED",
          });
        } finally {
          for (const runtime of runtimes) await runtime.stop();
          await stopUs3DatabaseFixture(f);
        }
      },
      120_000,
    );
    it.each(POSTGRES_TEST_IMAGES)(
      "rejects incomplete metadata, provider head drift and bounded locked publications on %s",
      async (image) => {
        const f = await fixture(image);
        try {
          const references = new PublishedDeploymentReferences(f.source, f.policy, 500);
          const signal = () => new AbortController().signal;
          const incompleteId = randomUUID();
          const incompleteRef = await f.publish(
            "INPUT_PACKAGE",
            { ...f.input, id: incompleteId, entries: f.input.entries.slice(0, 5) },
            incompleteId,
          );
          const incompletePolicy = { ...f.policy, inputPackageRef: incompleteRef };
          await expect(
            new PublishedDeploymentReferences(f.source, incompletePolicy).assertCurrent(
              incompletePolicy,
              signal(),
            ),
          ).rejects.toThrow("DEPLOYMENT_INPUT_UNAVAILABLE");
          const selected = f.publications.find((value) => value.kind === "CONNECTOR_BINDING")!;
          const project = (
            selected.document.projects as unknown as { profileRef: ExactRevisionRef }[]
          )[0]!;
          await f.source.query(
            "UPDATE connector_profile_headers SET current_published_version=2 WHERE id=$1",
            [project.profileRef.id],
          );
          await expect(references.assertCurrent(f.policy, signal())).rejects.toThrow(
            "DEPLOYMENT_INPUT_UNAVAILABLE",
          );
          await f.source.query(
            "UPDATE connector_profile_headers SET current_published_version=1 WHERE id=$1",
            [project.profileRef.id],
          );
          const partialId = randomUUID();
          const partialInput = {
            ...f.input,
            id: partialId,
            entries: f.input.entries.map((entry) => {
              const body = Object.fromEntries(
                Object.entries(entry).filter(([key]) => key !== "contentHash"),
              );
              const partial = { ...body, projectIds: [f.projectId] };
              return { ...partial, contentHash: pilotContentHash(partial) };
            }),
          };
          const partialRef = await f.publish("INPUT_PACKAGE", partialInput, partialId);
          const partialPolicy = { ...f.policy, inputPackageRef: partialRef };
          await expect(
            new PublishedDeploymentReferences(f.source, partialPolicy).assertCurrent(
              partialPolicy,
              signal(),
            ),
          ).rejects.toThrow("DEPLOYMENT_INPUT_UNAVAILABLE");
          const badHash = `sha256:${"b".repeat(64)}`;
          await f.source.query(
            "INSERT INTO connector_profile_revisions(id,workspace_id,header_id,version,status,content,content_hash,created_at) VALUES($1,$2,$3,2,'PUBLISHED','{}',$4,now())",
            [randomUUID(), f.workspaceId, project.profileRef.id, badHash],
          );
          await f.source.query(
            "UPDATE connector_profile_headers SET current_published_version=2 WHERE id=$1",
            [project.profileRef.id],
          );
          const projects = selected.document.projects as unknown as {
            profileRef: ExactRevisionRef;
          }[];
          const badRef = await f.publish("CONNECTOR_BINDING", {
            ...selected.document,
            projects: projects.map((entry, index) =>
              index === 0
                ? {
                    ...entry,
                    profileRef: { ...entry.profileRef, version: 2, contentHash: badHash },
                  }
                : entry,
            ),
          });
          const badPolicy = {
            ...f.policy,
            connectorBindings: f.policy.connectorBindings.map((value) =>
              value.ref.id === selected.ref.id ? { ...value, ref: badRef } : value,
            ),
          };
          await expect(
            new PublishedDeploymentReferences(f.source, badPolicy).assertCurrent(
              badPolicy,
              signal(),
            ),
          ).rejects.toThrow("DEPLOYMENT_INPUT_UNAVAILABLE");
          await f.source.query(
            "UPDATE connector_profile_headers SET current_published_version=1 WHERE id=$1",
            [project.profileRef.id],
          );
          const lock = f.source.createQueryRunner();
          await lock.connect();
          await lock.startTransaction();
          try {
            await lock.query(
              "SELECT * FROM runtime_configuration_headers WHERE configuration_id=$1 FOR UPDATE",
              [f.policy.inputPackageRef.id],
            );
            const started = performance.now();
            await expect(references.assertCurrent(f.policy, signal())).rejects.toThrow(
              "DEPLOYMENT_INPUT_UNAVAILABLE",
            );
            expect(performance.now() - started).toBeLessThan(2000);
          } finally {
            await lock.rollbackTransaction();
            await lock.release();
          }
          await references.assertCurrent(f.policy, signal());
        } finally {
          await stopUs3DatabaseFixture(f);
        }
      },
      120_000,
    );
  },
);

describe.runIf(process.env.AWP_RUN_CONTAINER_TESTS === "true")(
  "corporate QA host without providers",
  () => {
    it.each([
      { enabled: true, credentials: "absent", expected: "disabled" },
      { enabled: true, credentials: "present", expected: "enabled" },
      { enabled: true, credentials: "partial", expected: "rejected" },
      { enabled: false, credentials: "absent", expected: "strict" },
    ] as const)(
      "starts only with the dev flags (enabled=$enabled, credentials=$credentials)",
      async ({ enabled, credentials, expected }) => {
        const originalEnv = { ...process.env };
        const directory = mkdtempSync(join(tmpdir(), "qa-host-dev-"));
        const log = vi.spyOn(console, "log");
        const loadEnvironment = vi.spyOn(runtime, "loadEnvironment");
        const loadQa = vi.spyOn(qaConfig, "parseCorporateQaHostConfig");
        const loadAgent = vi.spyOn(agentConfig, "parseCorporateAgentConfig");
        const loadQaFile = vi.spyOn(qaConfig, "loadCorporateQaHostConfig");
        const loadAgentFile = vi.spyOn(agentConfig, "loadCorporateAgentConfig");
        const corporateBootstrap = vi.spyOn(corporateMain, "bootstrapCorporateQaApplication");
        const apiBootstrap = vi.spyOn(apiMain, "bootstrapApi");
        let f: Awaited<ReturnType<typeof fixture>> | undefined;
        let app: Awaited<ReturnType<typeof startCorporateQaHost>> | undefined;
        try {
          f = await fixture(POSTGRES_TEST_IMAGES[0], true, credentials === "absent", enabled);
          for (const projectId of f.policy.projectIds) {
            const record = {
              schemaVersion: 1 as const,
              kind: "DEPLOYMENT" as const,
              id: f.policy.deploymentId,
              version: 1,
              workspaceId: f.workspaceId,
              projectId,
              actorRef: us3Actor.principalId,
              correlationId: randomUUID(),
              createdAt: new Date().toISOString(),
              body: f.policy,
            };
            await new PilotRepository(f.source).publish(
              { ...record, contentHash: pilotContentHash(record) } as unknown as PilotRecord,
              0,
            );
          }
          const write = (name: string, value: unknown) => {
            const path = join(directory, name);
            writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
            return path;
          };
          const workspace = JSON.parse(
            readFileSync("infra/deploy/workspace.config.example.json", "utf8"),
          );
          workspace.tokens.issuer = "https://10.42.0.1/oidc";
          workspace.tokens.audience = "awp-api";
          workspace.session.policyRef = f.policy.identityPolicyRef;
          workspace.session.browserOrigin = "https://web.example.test";
          workspace.session.callbackUrl = "https://web.example.test/api/v1/auth/callback";
          workspace.network = { ...f.networkBody, ref: f.networkRef };
          const policyHash = pilotContentHash(f.policy);
          const environment: Record<string, string | undefined> = {
            AWP_ENVIRONMENT: "NON_PROD",
            NODE_ENV: "test",
            AWP_PILOT_ADAPTER_MODE: "controlled-sandbox",
            AWP_RUNTIME_PROFILE: "non-local",
            AWP_COMPOSITION: f.policy.compositionKey,
            AWP_DEPLOYMENT_PROFILE: "integration",
            AWP_DEPLOYMENT_CONFIG: JSON.stringify(f.policy),
            AWP_DATABASE_URL: f.postgres.url,
            AWP_WORKSPACE_DATABASE_URL: f.postgres.url,
            AWP_WORKSPACE_DATABASE_URL_FILE: undefined,
            AWP_WORKSPACE_DATABASE_TLS: "disable",
            AWP_EXTERNAL_NETWORK_MODE: "allowlisted",
            AWP_MOCK_HUB_URL: undefined,
            AWP_IDENTITY_ISSUER: workspace.tokens.issuer,
            AWP_IDENTITY_AUDIENCE: workspace.tokens.audience,
            AWP_RUNTIME_IMAGE_DIGEST: f.policy.imageDigest,
            AWP_SUPERADMIN_ENVIRONMENT: enabled ? "dev" : undefined,
            AWP_QA_WITHOUT_PROVIDERS_DEV: enabled ? "true" : undefined,
            AWP_WORKSPACE_CONFIG_PATH: write("workspace.json", workspace),
            AWP_SESSION_KEYS_PATH: write("keys.json", {
              [workspace.encryptionKeyId]: Buffer.alloc(32, 1).toString("base64"),
            }),
            AWP_CORPORATE_VAULT_CONFIG_PATH: join(directory, "absent-vault.json"),
            AWP_CORPORATE_SIGNING_CONFIG_PATH: join(directory, "absent-signing.json"),
            AWP_CORPORATE_QA_CONFIG_PATH: write("qa.json", {
              schemaVersion: 1,
              deploymentPolicyHash: policyHash,
              readinessPins: [],
              dodPins: [],
              defectPins: [],
              completionPins: [],
              stepUpPermissions: [],
            }),
            AWP_CORPORATE_AGENT_CONFIG_PATH: write("agent.json", {
              schemaVersion: 1,
              deploymentPolicyHash: policyHash,
              projects: f.policy.projectIds.map((projectId) => ({
                workspaceId: f!.workspaceId,
                projectId,
                servicePrincipalId: randomUUID(),
                serviceIdentity: {
                  issuer: "urn:service",
                  subject: "service",
                  serviceKey: "service",
                },
                actions: [
                  { action: "qa.run", humanPermission: "qa.run", servicePermission: "qa.run" },
                ],
              })),
            }),
            AWP_CORPORATE_REPORT_POLICY_PATH: join(directory, "absent-report-policy.json"),
            AWP_CORPORATE_REPORT_LOCATORS_PATH: join(directory, "absent-report-locators.json"),
            AWP_TELEMETRY_CLIENT_CERT_PATH:
              credentials === "absent" ? undefined : write("cert.pem", "test certificate"),
            AWP_TELEMETRY_CLIENT_KEY_PATH:
              credentials === "present" ? write("key.pem", "test key") : undefined,
            PORT: "0",
          };
          for (const [key, value] of Object.entries(environment)) vi.stubEnv(key, value);
          loadEnvironment.mockClear();
          loadQa.mockClear();
          loadAgent.mockClear();
          loadQaFile.mockClear();
          loadAgentFile.mockClear();
          corporateBootstrap.mockClear();
          apiBootstrap.mockClear();
          if (expected === "strict") {
            await expect(startCorporateQaHost()).rejects.toThrow("REQUIRED_CONNECTOR_MISSING");
            return;
          }
          if (expected === "rejected") {
            await expect(startCorporateQaHost()).rejects.toThrow(
              "CORPORATE_TELEMETRY_CREDENTIAL_REQUIRED",
            );
            expect(loadQaFile).not.toHaveBeenCalled();
            expect(loadAgentFile).not.toHaveBeenCalled();
            return;
          }
          app = await startCorporateQaHost();
          expect(loadEnvironment).toHaveBeenCalledOnce();
          expect(loadQa).toHaveBeenCalledOnce();
          expect(loadAgent).toHaveBeenCalledOnce();
          expect(loadQaFile).not.toHaveBeenCalled();
          expect(loadAgentFile).not.toHaveBeenCalled();
          expect(corporateBootstrap).toHaveBeenCalledOnce();
          expect(apiBootstrap).toHaveBeenCalledOnce();
          const context = corporateBootstrap.mock.calls[0]![4];
          expect(context.environment).toBe(loadEnvironment.mock.results[0]!.value);
          expect(context.qaConfig).toBe(loadQa.mock.results[0]!.value);
          expect(context.agentConfig).toBe(loadAgent.mock.results[0]!.value);
          expect(loadQa.mock.calls[0]![1]).toBe(context.environment);
          expect(loadAgent.mock.calls[0]![1]).toBe(context.environment);
          expect(apiBootstrap.mock.calls[0]![2]).toBe(context);
          if (expected === "disabled") {
            const references = new PublishedDeploymentReferences(f.source, f.policy, 1000, {
              component: "api",
              env: process.env,
            });
            const readiness = await f.source.transaction((manager) =>
              references.current(
                manager,
                { workspaceId: f!.workspaceId, projectId: f!.projectId },
                f!.policy.inputPackageRef,
              ),
            );
            expect(readiness.entries).toHaveLength(12);
            expect(
              readiness.entries.every(
                (entry) =>
                  entry.status === "BLOCKED_INPUT" &&
                  entry.reasonCodes.includes("NOT_REVIEWED_DEV"),
              ),
            ).toBe(true);
            const strictPolicy = {
              ...f.policy,
              endpoints: f.policy.endpoints.filter((endpoint) => endpoint.purpose !== "vault"),
              connectorBindings: ["jira", "gitlab", "mattermost"].map((provider) => ({
                provider,
                ref: {
                  id: `published-${provider}`,
                  version: 1,
                  contentHash: f!.policy.inputPackageRef.contentHash,
                },
              })),
            };
            const strictReferences = new PublishedDeploymentReferences(
              f.source,
              strictPolicy,
              1000,
            );
            await expect(
              f.source.transaction((manager) =>
                strictReferences.current(
                  manager,
                  { workspaceId: f!.workspaceId, projectId: f!.projectId },
                  f!.policy.inputPackageRef,
                ),
              ),
            ).rejects.toThrow("DEPLOYMENT_INPUT_UNAVAILABLE");
          }
          const response = await fetch(`${await app.getUrl()}/health/ready`);
          expect(response.status).toBe(200);
          expect(await response.json()).toMatchObject({
            providers: {
              jira: "CONFIGURED",
              mattermost: "NOT_CONFIGURED",
              gitlab: "NOT_CONFIGURED",
              signing: "NOT_CONFIGURED",
            },
          });
          expect(log).toHaveBeenCalledWith(
            "AWP_QA_WITHOUT_PROVIDERS_DEV active, providers: jira=CONFIGURED, mattermost=NOT_CONFIGURED, gitlab=NOT_CONFIGURED, signing=NOT_CONFIGURED",
          );
          if (expected === "disabled") expect(log).toHaveBeenCalledWith("telemetry=DISABLED_DEV");
          else expect(log).not.toHaveBeenCalledWith("telemetry=DISABLED_DEV");
        } finally {
          await app?.close();
          if (f) await stopUs3DatabaseFixture(f);
          vi.unstubAllEnvs();
          for (const key of Object.keys(process.env)) {
            if (!(key in originalEnv)) Reflect.deleteProperty(process.env, key);
          }
          Object.assign(process.env, originalEnv);
          log.mockRestore();
          loadEnvironment.mockRestore();
          loadQa.mockRestore();
          loadAgent.mockRestore();
          loadQaFile.mockRestore();
          loadAgentFile.mockRestore();
          corporateBootstrap.mockRestore();
          apiBootstrap.mockRestore();
          rmSync(directory, { recursive: true, force: true });
        }
      },
      360_000,
    );
  },
);
