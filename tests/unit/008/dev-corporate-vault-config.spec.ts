import { describe, expect, it, vi } from "vitest";

import { pilotContentHash } from "../../../packages/platform-core/src/index.ts";
import { parseCorporateVaultConfig } from "../../../packages/runtime-composition/src/security/corporate-vault-config.ts";
import {
  devVaultFields,
  generateDevCorporateVaultConfig,
} from "../../../tools/deploy/dev-corporate-vault-config.mts";

const ref = (id: string) => ({ id, version: 1, contentHash: `sha256:${"a".repeat(64)}` as const });
vi.mock("../../../packages/runtime-composition/src/pilot/dev-qa-jira-refs.ts", () => ({
  loadDevQaJiraRefs: async () => ({
    bindingRef: ref("binding"),
    profileRef: ref("profile"),
    mappingRef: ref("mapping"),
    connectionRef: ref("connection"),
  }),
}));

describe("dev Vault configuration", () => {
  const env = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" };
  const deployment = {
    workspaceId: "workspace",
    projectIds: ["project"],
    networkPolicyRef: ref("network"),
    secretResolverPolicyRef: ref("secret-policy"),
  } as never;
  it("pins the deployment and actual Jira references with shared latest PAT", async () => {
    const source = {
      query: vi
        .fn()
        .mockResolvedValueOnce([{ id: "service", kind: "SERVICE" }])
        .mockResolvedValueOnce([
          { semantic_body: { validUntil: new Date(Date.now() + 60000).toISOString() } },
        ]),
    } as never;
    const config = await generateDevCorporateVaultConfig(source, deployment, env);
    expect(config.deploymentPolicyHash).toBe(pilotContentHash(deployment));
    expect(config.vault).toMatchObject({
      vaultOrigin: "https://vault.dev.sberdevices.ru",
      authMount: "advosd",
      role: "d-rndml",
    });
    expect(devVaultFields).toEqual({
      JIRA: "JIRA_TOKEN",
      GITLAB: "GITLAB_TOKEN",
      MATTERMOST: "MATTERMOST_BOT_TOKEN",
    });
    expect(config.connectors).toHaveLength(1);
    for (const entry of config.connectors[0]!.credentials) {
      expect(entry.credential.authentication).toBe("BEARER");
      expect(entry.credential.mapping).toMatchObject({
        mount: "rndml",
        path: "team-workflow-platform/workspace",
        field: "JIRA_TOKEN",
        sharedCredential: true,
      });
      expect(entry.credential.mapping).not.toHaveProperty("secretVersion");
      expect(entry.approvedMappingHash).toBe(pilotContentHash(entry.credential.mapping));
    }
  });
  it("gives the dev worker only Jira token mappings", async () => {
    const query = vi.fn().mockResolvedValueOnce([{ id: "service", kind: "SERVICE" }]).mockResolvedValueOnce([
      { semantic_body: { validUntil: new Date(Date.now() + 60000).toISOString() } },
    ]);
    const config = await generateDevCorporateVaultConfig({ query } as never, deployment, env, "worker");
    expect(config.connectors).toHaveLength(1);
    expect(config.connectors[0]!.credentials.map((item) => item.credential.mapping.field)).toEqual([
      "JIRA_TOKEN", "JIRA_TOKEN",
    ]);
  });
  it("generates a configuration accepted by the normal parser and rejects tampering", async () => {
    const source = {
      query: vi
        .fn()
        .mockResolvedValueOnce([{ id: "service", kind: "SERVICE" }])
        .mockResolvedValueOnce([
          { semantic_body: { validUntil: new Date(Date.now() + 60000).toISOString() } },
        ]),
    } as never;
    const deploymentWithVault = {
      ...(deployment as object),
      endpoints: [{ purpose: "vault", allowedOrigin: "https://vault.dev.sberdevices.ru" }],
    };
    const config = await generateDevCorporateVaultConfig(source, deploymentWithVault as never, env);
    const publications = [
      { kind: "SECRET_RESOLVER_POLICY", ref: ref("secret-policy"), document: {} },
      {
        kind: "CONNECTOR_BINDING",
        document: {
          provider: "jira",
          projects: [
            {
              projectId: "project",
              integrationBindingRef: ref("binding"),
              profileRef: ref("profile"),
              connectionRef: ref("connection"),
              endpoint: "https://tasks.sberdevices.ru",
            },
          ],
        },
      },
    ];
    const environment = {
      profile: "non-local",
      environmentScope: "NON_PROD",
      deployment: deploymentWithVault,
    } as never;
    const options = {
      component: "api" as const,
      env: { ...env, AWP_QA_WITHOUT_PROVIDERS_DEV: "true" },
    };
    expect(
      parseCorporateVaultConfig(config, environment, publications as never, options).connectors,
    ).toHaveLength(1);
    config.connectors[0]!.credentials[0]!.approvedMappingHash = "sha256:bad" as never;
    expect(() =>
      parseCorporateVaultConfig(config, environment, publications as never, options),
    ).toThrow("CORPORATE_VAULT_CONFIG_INVALID");
  });
  it.each([[[]], [[{ id: "person", kind: "HUMAN" }]]])(
    "requires exactly one SERVICE identity",
    async (identities) => {
      const source = { query: vi.fn().mockResolvedValueOnce(identities) } as never;
      await expect(generateDevCorporateVaultConfig(source, deployment, env)).rejects.toThrow(
        "DEV_VAULT_CONFIG_IDENTITY_REQUIRED",
      );
    },
  );
  it.each(["invalid", "2000-01-01T00:00:00Z"])(
    "rejects invalid or expired network publication %s",
    async (validUntil) => {
      const source = {
        query: vi
          .fn()
          .mockResolvedValueOnce([{ id: "service", kind: "SERVICE" }])
          .mockResolvedValueOnce([{ semantic_body: { validUntil } }]),
      } as never;
      await expect(generateDevCorporateVaultConfig(source, deployment, env)).rejects.toThrow(
        "DEV_VAULT_CONFIG_NETWORK_REQUIRED",
      );
    },
  );
  it.each([
    { ...env, AWP_ENVIRONMENT: "PROD" },
    { ...env, AWP_SUPERADMIN_ENVIRONMENT: "prod" },
  ])("rejects outside dev flags", async (denied) => {
    await expect(generateDevCorporateVaultConfig({} as never, deployment, denied)).rejects.toThrow(
      "DEV_VAULT_CONFIG_ENVIRONMENT_DENIED",
    );
  });
});
