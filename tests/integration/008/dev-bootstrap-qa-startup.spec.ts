import "../../../apps/api/node_modules/reflect-metadata/Reflect.js";

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { startCorporateQaHost } from "../../../apps/api/src/corporate-host.ts";
import { pilotContentHash } from "../../../packages/platform-core/src/index.ts";
import {
  finalizeWorkspaceIdentityPolicy,
  workspaceIdentityPolicyDocument,
} from "../../../packages/runtime-composition/src/bootstrap/workspace-identity-policy.ts";
import { loadWorkspaceInstallationConfig } from "../../../packages/runtime-composition/src/bootstrap/workspace-installation.ts";
import { runtimePersistence } from "../../../packages/runtime-composition/src/pilot/composition.ts";
import { publishDevJiraProjectBinding } from "../../../tools/deploy/dev-jira-binding.mts";
import { publishDevJiraNetworkPolicy } from "../../../tools/deploy/dev-jira-network-bootstrap.mts";
import { publishDevJiraConfiguration } from "../../../tools/deploy/dev-jira-publication.mts";
import { generateDevNetworkDeadlinePolicy } from "../../../tools/deploy/dev-network-deadline-bootstrap.mts";
import { publishGeneratedDevRuntime } from "../../../tools/deploy/dev-runtime-bootstrap.mts";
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

describe.runIf(process.env.AWP_RUN_CONTAINER_TESTS === "true")(
  "generated dev bootstrap starts corporate QA host",
  () => {
    it("starts with the published configuration and reports ready without providers", async () => {
      const originalEnv = { ...process.env };
      const directory = mkdtempSync(join(tmpdir(), "awp-bootstrap-qa-host-"));
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      let fixture: Awaited<ReturnType<typeof startUs3DatabaseFixture>> | undefined;
      let app: Awaited<ReturnType<typeof startCorporateQaHost>> | undefined;
      try {
        const persistence = runtimePersistence("qa-jira-gitlab-mattermost-test");
        fixture = await startUs3DatabaseFixture({
          postgresImage: POSTGRES_TEST_IMAGES[0]!,
          entities: persistence.entities,
          migrations: persistence.migrations,
        });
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
        const browser = "https://workflow-platform.dev.sberdevices.ru";
        const validUntil = new Date(Date.now() + 3_600_000).toISOString();
        const networkDocument = {
          mode: original.network.mode,
          validUntil,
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
        const write = (name: string, value: string) => {
          const path = join(directory, name);
          writeFileSync(path, value);
          return path;
        };
        const workspacePath = write("workspace.json", JSON.stringify(workspace));
        const bootstrapEnv = {
          AWP_ENVIRONMENT: "NON_PROD",
          AWP_SUPERADMIN_ENVIRONMENT: "dev",
          AWP_QA_WITHOUT_PROVIDERS_DEV: "true",
          AWP_WORKSPACE_CONFIG_PATH: workspacePath,
          AWP_DEV_BOOTSTRAP_SSO_CIDRS: "192.0.2.1/32",
          AWP_DEV_BOOTSTRAP_VAULT_CIDRS: "172.18.0.143/32",
          AWP_RUNTIME_IMAGE_DIGEST: `sha256:${"a".repeat(64)}`,
        };
        await publishDevJiraNetworkPolicy(fixture.source, bootstrapEnv);
        const published = await publishDevJiraConfiguration(fixture.source, bootstrapEnv);
        const jira = await publishDevJiraProjectBinding(fixture.source, bootstrapEnv, published);
        await seedDevPilotFixture(fixture.source, bootstrapEnv, jira.integrationBindingRef);
        const deployment = await publishGeneratedDevRuntime(fixture.source, bootstrapEnv, jira);
        expect(deployment.endpoints.find((endpoint) => endpoint.purpose === "jira")).toMatchObject({
          url: "https://tasks.sberdevices.ru",
          allowedOrigin: "https://tasks.sberdevices.ru",
        });
        const lines = log.mock.calls.map(([value]) => String(value));
        const output = (name: string) => {
          const prefix = `${name}=`;
          const line = lines.find((value) => value.startsWith(prefix));
          expect(line).toBeDefined();
          return line!.slice(prefix.length);
        };
        const deploymentOutput = output("AWP_DEPLOYMENT_CONFIG");
        expect(JSON.parse(deploymentOutput) as unknown).toEqual(deployment);
        expect(output("deploymentPolicyHash")).toBe(pilotContentHash(deployment));
        expect(
          lines.some((line) =>
            line.startsWith(
              `DEV_RUNTIME_BOOTSTRAP_VALIDITY validUntil=${validUntil} remainingSeconds=`,
            ),
          ),
        ).toBe(true);
        const environment: Record<string, string | undefined> = {
          ...bootstrapEnv,
          NODE_ENV: "test",
          AWP_PILOT_ADAPTER_MODE: "controlled-sandbox",
          AWP_RUNTIME_PROFILE: "non-local",
          AWP_COMPOSITION: deployment.compositionKey,
          AWP_DEPLOYMENT_PROFILE: deployment.deploymentProfile,
          AWP_DEPLOYMENT_CONFIG: deploymentOutput,
          AWP_DATABASE_URL: fixture.postgres.url,
          AWP_WORKSPACE_DATABASE_URL: fixture.postgres.url,
          AWP_WORKSPACE_DATABASE_URL_FILE: undefined,
          AWP_WORKSPACE_DATABASE_TLS: "disable",
          AWP_EXTERNAL_NETWORK_MODE: "allowlisted",
          AWP_MOCK_HUB_URL: undefined,
          AWP_IDENTITY_ISSUER: workspace.tokens.issuer,
          AWP_IDENTITY_AUDIENCE: workspace.tokens.audience,
          AWP_RUNTIME_IMAGE_DIGEST: deployment.imageDigest,
          AWP_SESSION_KEYS_PATH: write(
            "keys.json",
            JSON.stringify({ [workspace.encryptionKeyId]: Buffer.alloc(32, 1).toString("base64") }),
          ),
          AWP_CORPORATE_VAULT_CONFIG_PATH: join(directory, "absent-vault.json"),
          AWP_CORPORATE_SIGNING_CONFIG_PATH: join(directory, "absent-signing.json"),
          AWP_CORPORATE_QA_CONFIG_PATH: write("qa.json", output("CORPORATE_QA_CONFIG")),
          AWP_CORPORATE_AGENT_CONFIG_PATH: write("agent.json", output("CORPORATE_AGENT_CONFIG")),
          AWP_CORPORATE_REPORT_POLICY_PATH: join(directory, "absent-report-policy.json"),
          AWP_CORPORATE_REPORT_LOCATORS_PATH: join(directory, "absent-report-locators.json"),
          AWP_CORPORATE_CA_PATH: undefined,
          AWP_OIDC_CA_PATH: undefined,
          AWP_TELEMETRY_CLIENT_CERT_PATH: undefined,
          AWP_TELEMETRY_CLIENT_KEY_PATH: undefined,
          PORT: "0",
        };
        for (const [key, value] of Object.entries(environment)) vi.stubEnv(key, value);
        app = await startCorporateQaHost();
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
        expect(log).toHaveBeenCalledWith("providers: mattermost=NOT_CONFIGURED");
        expect(log).toHaveBeenCalledWith("telemetry=DISABLED_DEV");
        await app.close();
        app = undefined;

        vi.stubEnv("AWP_DEPLOYMENT_CONFIG", undefined);
        vi.stubEnv("AWP_CORPORATE_QA_CONFIG_PATH", undefined);
        vi.stubEnv("AWP_CORPORATE_AGENT_CONFIG_PATH", undefined);
        const source = fixture.source;
        const policies = async () =>
          (await source.query(
            "SELECT kind,configuration_id,version,content_hash,semantic_body FROM runtime_configuration_revisions WHERE workspace_id=$1 ORDER BY kind,configuration_id,version",
            [workspaceId],
          )) as {
            kind: string;
            configuration_id: string;
            version: number;
            content_hash: string;
            semantic_body: unknown;
          }[];
        const originalPolicies = await policies();
        expect(originalPolicies).toHaveLength(18);
        const network = generateDevNetworkDeadlinePolicy(bootstrapEnv, false, false);
        expect(originalPolicies).toEqual(
          expect.arrayContaining(
            [network.previous.ref, network.ref].map((ref) =>
              expect.objectContaining({
                kind: "NETWORK_POLICY",
                configuration_id: ref.id,
                version: ref.version,
                content_hash: ref.contentHash,
              }),
            ),
          ),
        );
        const digestB = `sha256:${"b".repeat(64)}`;
        for (const [digest, version] of [
          [bootstrapEnv.AWP_RUNTIME_IMAGE_DIGEST, 1],
          [bootstrapEnv.AWP_RUNTIME_IMAGE_DIGEST, 1],
          [digestB, 2],
        ] as const) {
          const current = await publishGeneratedDevRuntime(
            source,
            { ...bootstrapEnv, AWP_RUNTIME_IMAGE_DIGEST: digest },
            jira,
          );
          expect(current.version).toBe(version);
          expect(current.imageDigest).toBe(digest);
          expect(current.identityPolicyRef).toEqual(workspace.session.policyRef);
          expect(current.identityPolicyRef.contentHash).toBe(
            pilotContentHash(workspaceIdentityPolicyDocument(workspace)),
          );
          expect(await policies()).toEqual(originalPolicies);
          const revisions = (await source.query(
            "SELECT version FROM pilot_record_revisions WHERE workspace_id=$1 AND project_id=$2 AND kind='DEPLOYMENT' ORDER BY version",
            [workspaceId, projectId],
          )) as { version: number }[];
          expect(revisions.map((revision) => revision.version)).toEqual(
            version === 1 ? [1] : [1, 2],
          );
          vi.stubEnv("AWP_RUNTIME_IMAGE_DIGEST", digest);
          log.mockClear();
          app = await startCorporateQaHost();
          expect((await fetch(`${await app.getUrl()}/health/ready`)).status).toBe(200);
          expect(log).toHaveBeenCalledWith(
            `source=DB digest=${digest} deploymentId=${deployment.deploymentId} version=${version}`,
          );
          await app.close();
          app = undefined;
        }
        vi.stubEnv("AWP_RUNTIME_IMAGE_DIGEST", bootstrapEnv.AWP_RUNTIME_IMAGE_DIGEST);
        await expect(startCorporateQaHost()).rejects.toThrow("CORPORATE_QA_DEPLOYMENT_NOT_FOUND");
        expect(await policies()).toEqual(originalPolicies);
      } finally {
        await app?.close();
        if (fixture) await stopUs3DatabaseFixture(fixture);
        vi.unstubAllEnvs();
        for (const key of Object.keys(process.env)) {
          if (!(key in originalEnv)) Reflect.deleteProperty(process.env, key);
        }
        Object.assign(process.env, originalEnv);
        log.mockRestore();
        rmSync(directory, { recursive: true, force: true });
      }
    }, 360_000);
  },
);
