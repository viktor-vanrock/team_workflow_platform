import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { parseCorporateVaultConfig } from "../../../apps/api/src/extensions/corporate-vault-config.ts";
import { pilotContentHash } from "../../../packages/platform-core/src/index.ts";
import { loadOptionalDevApiCorporateVaultConfig } from "../../../packages/runtime-composition/src/security/corporate-vault-config.ts";

const scope = { workspaceId: "workspace", projectId: "project", servicePrincipalId: "service" };
const ref = { id: "approved", version: 1, contentHash: `sha256:${"a".repeat(64)}` };
const policy = {
  workspaceId: scope.workspaceId,
  projectIds: [scope.projectId],
  secretResolverPolicyRef: ref,
  endpoints: [{ purpose: "vault", allowedOrigin: "https://vault.example" }],
};
const environment = {
  profile: "non-local",
  environmentScope: "NON_PROD",
  deployment: policy,
} as never;
function fixture() {
  const connectors = ["JIRA", "GITLAB", "MATTERMOST"].map((provider) => {
    const binding = {
      ...scope,
      provider,
      mode: "CORPORATE",
      endpoint: `https://${provider.toLowerCase()}.example`,
      ref,
      profileRef: ref,
      connectionRef: ref,
      policyRef: ref,
      expiresAt: "2099-01-01T00:00:00.000Z",
      routes: [{ method: "GET", path: "/", match: "EXACT", purpose: "CONNECTOR_READ" }],
    };
    const mapping = {
      ref,
      secretRef: `secretref://${provider.toLowerCase()}/read`,
      use: {
        ...scope,
        purpose: "CONNECTOR_READ",
        profileRef: ref,
        connectionRef: ref,
        policyRef: ref,
      },
      mount: "secret",
      path: `${provider.toLowerCase()}/read`,
      field: "credential",
      secretVersion: 1,
      maximumLeaseMs: 1000,
    };
    return {
      grant: {
        binding,
        integrationBindingRef: ref,
        serviceIdentity: {
          issuer: "https://identity.example",
          subject: "service",
          serviceKey: "worker",
        },
        permissions: { CONNECTOR_READ: "integration.use" },
      },
      credentials: [
        {
          credential: { authentication: "BEARER", mapping },
          approvedMappingHash: pilotContentHash(mapping),
        },
      ],
    };
  });
  const publications = [
    { kind: "SECRET_RESOLVER_POLICY", ref, document: {} },
    ...connectors.map(({ grant }) => ({
      kind: "CONNECTOR_BINDING",
      document: {
        provider: grant.binding.provider.toLowerCase(),
        projects: [
          {
            projectId: scope.projectId,
            integrationBindingRef: ref,
            profileRef: ref,
            connectionRef: ref,
            endpoint: grant.binding.endpoint,
          },
        ],
      },
    })),
  ];
  return {
    config: {
      schemaVersion: 1,
      deploymentPolicyHash: pilotContentHash(policy),
      vault: {
        vaultOrigin: "https://vault.example",
        namespace: "team/",
        authMount: "kubernetes",
        role: "service",
        serviceAccountTokenFile: "/var/run/token",
        deadlineMs: 1000,
        maximumResponseBytes: 4096,
      },
      connectors,
    },
    publications,
  };
}

describe("corporate Vault configuration", () => {
  it("permits only a write-only fixed Mattermost credential in the opted-in demo worker", () => {
    const { config, publications } = fixture();
    const workspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
    const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
    const deployment = { ...policy, workspaceId, projectIds: [projectId] };
    const scopedEnvironment = {
      profile: "non-local",
      environmentScope: "NON_PROD",
      deployment,
    } as never;
    const connectors = [config.connectors[0]!, config.connectors[2]!].map((connector) => {
      const isMattermost = connector.grant.binding.provider === "MATTERMOST";
      const binding = {
        ...connector.grant.binding,
        workspaceId,
        projectId,
        ...(isMattermost
          ? {
              endpoint: "https://mm.sberdevices.ru",
              routes: [
                {
                  method: "POST",
                  path: "/api/v4/posts",
                  match: "EXACT",
                  purpose: "CONNECTOR_WRITE",
                },
              ],
            }
          : {}),
      };
      const original = connector.credentials[0]!;
      const mapping = {
        ...original.credential.mapping,
        use: {
          ...original.credential.mapping.use,
          workspaceId,
          projectId,
          ...(isMattermost ? { purpose: "CONNECTOR_WRITE" } : {}),
        },
        ...(isMattermost
          ? {
              mount: "rndml",
              path: "team-workflow-platform/workspace",
              field: "MATTERMOST_BOT_TOKEN",
            }
          : {}),
      };
      return {
        grant: {
          ...connector.grant,
          binding,
          ...(isMattermost ? { permissions: { CONNECTOR_WRITE: "integration.use" } } : {}),
        },
        credentials: [
          {
            credential: { ...original.credential, mapping },
            approvedMappingHash: pilotContentHash(mapping),
          },
        ],
      };
    });
    const scopedConfig = {
      ...config,
      deploymentPolicyHash: pilotContentHash(deployment),
      connectors,
    };
    const scopedPublications = [
      publications[0]!,
      ...connectors.map(({ grant }) => ({
        kind: "CONNECTOR_BINDING",
        document: {
          provider: grant.binding.provider.toLowerCase(),
          projects: [
            {
              projectId,
              integrationBindingRef: ref,
              profileRef: ref,
              connectionRef: ref,
              endpoint: grant.binding.endpoint,
            },
          ],
        },
      })),
    ];
    const env = {
      AWP_ENVIRONMENT: "NON_PROD",
      AWP_SUPERADMIN_ENVIRONMENT: "dev",
      AWP_DEV_MATTERMOST_ENABLED: "true",
    };
    const options = { component: "worker" as const, env };
    expect(
      parseCorporateVaultConfig(
        scopedConfig,
        scopedEnvironment,
        scopedPublications as never,
        options,
      ).connectors,
    ).toHaveLength(2);
    for (const flag of Object.keys(env))
      expect(() =>
        parseCorporateVaultConfig(scopedConfig, scopedEnvironment, scopedPublications as never, {
          ...options,
          env: { ...env, [flag]: undefined },
        }),
      ).toThrow("CORPORATE_VAULT_CONFIG_INVALID");
    const mm = connectors[1]!;
    const badField = { ...mm.credentials[0]!.credential.mapping, field: "JIRA_TOKEN" };
    expect(() =>
      parseCorporateVaultConfig(
        {
          ...scopedConfig,
          connectors: [
            connectors[0],
            {
              ...mm,
              credentials: [
                {
                  credential: { ...mm.credentials[0]!.credential, mapping: badField },
                  approvedMappingHash: pilotContentHash(badField),
                },
              ],
            },
          ],
        },
        scopedEnvironment,
        scopedPublications as never,
        options,
      ),
    ).toThrow("CORPORATE_VAULT_CONFIG_INVALID");
    expect(() =>
      parseCorporateVaultConfig(
        {
          ...scopedConfig,
          connectors: [
            connectors[0],
            {
              ...mm,
              grant: {
                ...mm.grant,
                binding: {
                  ...mm.grant.binding,
                  routes: [
                    {
                      method: "GET",
                      path: "/api/v4/posts",
                      match: "EXACT",
                      purpose: "CONNECTOR_READ",
                    },
                  ],
                },
              },
            },
          ],
        },
        scopedEnvironment,
        scopedPublications as never,
        options,
      ),
    ).toThrow("CORPORATE_VAULT_CONFIG_INVALID");
  });
  it("allows dev-only latest and explicitly shared mappings without weakening strict mode", () => {
    const { config, publications } = fixture();
    const entry = config.connectors[0]!.credentials[0]!;
    const { secretVersion: _version, ...rest } = entry.credential.mapping;
    void _version;
    const mapping = { ...rest, sharedCredential: true as const };
    const updated = {
      ...config,
      connectors: config.connectors.map((connector, index) =>
        index
          ? connector
          : {
              ...connector,
              credentials: [
                {
                  credential: { ...entry.credential, mapping },
                  approvedMappingHash: pilotContentHash(mapping),
                },
              ],
            },
      ),
    };
    const dev = { env: { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" } };
    expect(
      parseCorporateVaultConfig(updated, environment, publications as never, dev).connectors,
    ).toHaveLength(3);
    for (const env of [
      {},
      { AWP_ENVIRONMENT: "NON_PROD" },
      { AWP_ENVIRONMENT: "PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" },
    ]) {
      expect(() =>
        parseCorporateVaultConfig(updated, environment, publications as never, { env }),
      ).toThrow("CORPORATE_VAULT_CONFIG_INVALID");
    }
  });
  it("keeps worker Vault parsing strict when either dev flag is absent", () => {
    const { config, publications } = fixture();
    const jiraOnly = { ...config, connectors: config.connectors.slice(0, 1) };
    for (const env of [
      { AWP_ENVIRONMENT: "NON_PROD" },
      { AWP_SUPERADMIN_ENVIRONMENT: "dev" },
      { AWP_ENVIRONMENT: "PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" },
    ]) {
      expect(() =>
        parseCorporateVaultConfig(jiraOnly, environment, publications.slice(0, 2) as never, {
          component: "worker",
          env,
        }),
      ).toThrow("CORPORATE_VAULT_CONFIG_INVALID");
      expect(
        parseCorporateVaultConfig(config, environment, publications as never, {
          component: "worker",
          env,
        }).connectors,
      ).toHaveLength(3);
    }
  });
  it("only allows missing or empty vault config for the provider-free dev API", () => {
    const { publications } = fixture();
    const flags = { AWP_QA_WITHOUT_PROVIDERS_DEV: "true", AWP_SUPERADMIN_ENVIRONMENT: "dev" };
    const options = { component: "api" as const, env: flags };
    const directory = mkdtempSync(join(tmpdir(), "awp-vault-config-"));
    try {
      const path = join(directory, "vault-config");
      const env = { ...flags, AWP_CORPORATE_VAULT_CONFIG_PATH: path };
      const noProviders = publications.slice(0, 1) as never;
      expect(
        loadOptionalDevApiCorporateVaultConfig(environment, noProviders, env, options),
      ).toBeUndefined();
      writeFileSync(path, "  ");
      expect(
        loadOptionalDevApiCorporateVaultConfig(environment, noProviders, env, options),
      ).toBeUndefined();
      writeFileSync(path, "<no value>");
      expect(
        loadOptionalDevApiCorporateVaultConfig(environment, noProviders, env, options),
      ).toBeUndefined();
      expect(() =>
        loadOptionalDevApiCorporateVaultConfig(environment, publications as never, env, options),
      ).toThrow("CORPORATE_VAULT_CONFIG_REQUIRED");
      expect(() =>
        loadOptionalDevApiCorporateVaultConfig(environment, noProviders, env, {
          component: "worker",
          env: flags,
        }),
      ).toThrow("CORPORATE_VAULT_CONFIG_INVALID");
      writeFileSync(path, "not-json");
      expect(() =>
        loadOptionalDevApiCorporateVaultConfig(environment, noProviders, env, options),
      ).toThrow("CORPORATE_VAULT_CONFIG_INVALID");
      writeFileSync(path, "{}");
      expect(() =>
        loadOptionalDevApiCorporateVaultConfig(environment, noProviders, env, options),
      ).toThrow("CORPORATE_VAULT_CONFIG_INVALID");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  it("permits missing connectors only for dev API and never skips a published project binding", () => {
    const { config, publications } = fixture();
    const flags = { AWP_QA_WITHOUT_PROVIDERS_DEV: "true", AWP_SUPERADMIN_ENVIRONMENT: "dev" };
    const options = { component: "api" as const, env: flags };
    const empty = { ...config, connectors: [] };
    expect(() =>
      parseCorporateVaultConfig(empty, environment, publications.slice(0, 1) as never),
    ).toThrow("CORPORATE_VAULT_CONFIG_INVALID");
    expect(() =>
      parseCorporateVaultConfig(empty, environment, publications as never, options),
    ).toThrow("CORPORATE_VAULT_CONFIG_INVALID");
    expect(
      parseCorporateVaultConfig(empty, environment, publications.slice(0, 1) as never, options)
        .connectors,
    ).toEqual([]);
    expect(() =>
      parseCorporateVaultConfig(empty, environment, publications.slice(0, 1) as never, {
        component: "worker",
        env: flags,
      }),
    ).toThrow("CORPORATE_VAULT_CONFIG_INVALID");
    const jiraOnly = { ...config, connectors: config.connectors.slice(0, 1) };
    expect(
      parseCorporateVaultConfig(jiraOnly, environment, publications.slice(0, 2) as never, options)
        .connectors,
    ).toHaveLength(1);
    const invalid = structuredClone(jiraOnly);
    invalid.connectors[0]!.credentials[0]!.credential.mapping.field = "tampered";
    expect(() =>
      parseCorporateVaultConfig(invalid, environment, publications.slice(0, 2) as never, options),
    ).toThrow("CORPORATE_VAULT_CONFIG_INVALID");
  });
  it("allows only mappings approved by the published scoped policies", () => {
    const { config, publications } = fixture();
    expect(
      parseCorporateVaultConfig(config, environment, publications as never).connectors,
    ).toHaveLength(3);
    const altered = structuredClone(config);
    altered.connectors[0]!.credentials[0]!.credential.mapping.field = "other";
    expect(() => parseCorporateVaultConfig(altered, environment, publications as never)).toThrow(
      "CORPORATE_VAULT_CONFIG_INVALID",
    );
    const revoked = [
      { kind: "SECRET_RESOLVER_POLICY", ref: { ...ref, version: 2 }, document: {} },
      ...publications.slice(1),
    ];
    expect(() => parseCorporateVaultConfig(config, environment, revoked as never)).toThrow(
      "CORPORATE_VAULT_CONFIG_INVALID",
    );
  });
  it("rejects a provider token in configuration", () => {
    const { config, publications } = fixture();
    expect(() =>
      parseCorporateVaultConfig(
        { ...config, token: "not-real" },
        environment,
        publications as never,
      ),
    ).toThrow("CORPORATE_VAULT_CONFIG_INVALID");
  });
});
