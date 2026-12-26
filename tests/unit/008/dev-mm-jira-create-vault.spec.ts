import { expect, it, vi } from "vitest";

import { pilotContentHash } from "../../../packages/platform-core/src/index.ts";
import { generateDevCorporateVaultConfig } from "../../../packages/runtime-composition/src/pilot/dev-corporate-vault-config.ts";
import { parseCorporateVaultConfig } from "../../../packages/runtime-composition/src/security/corporate-vault-config.ts";

const mocks = vi.hoisted(() => ({ qa: vi.fn(), create: vi.fn(), published: vi.fn() }));
vi.mock("../../../packages/runtime-composition/src/pilot/dev-qa-jira-refs.ts", () => ({ loadDevQaJiraRefs: mocks.qa }));
vi.mock("../../../packages/runtime-composition/src/pilot/dev-mm-jira-create-refs.ts", () => ({ loadDevMmJiraCreateRefs: mocks.create }));
vi.mock("../../../packages/runtime-composition/src/pilot/published-deployment-references.ts", () => ({
  PublishedDeploymentReferences: class { async load() { return await mocks.published(); } },
}));

it("creates separately pinned Jira grants and rejects cross-binding credential configuration", async () => {
  const ref = (id: string) => ({ id, version: 1, contentHash: `sha256:${"a".repeat(64)}` as const });
  const ids = "0f8d6676-95bd-4fc2-bda8-bf6d9f149";
  const qa = { bindingRef: ref(`${ids}104`), profileRef: ref(`${ids}103`), mappingRef: ref(`${ids}102`), connectionRef: ref(`${ids}101`) };
  const create = { bindingRef: ref(`${ids}107`), profileRef: ref(`${ids}106`), mappingRef: ref(`${ids}105`), connectionRef: qa.connectionRef };
  mocks.qa.mockResolvedValue(qa);
  mocks.create.mockResolvedValue(create);
  const workspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
  const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
  const mm = { bindingRef: ref(`${ids}204`), profileRef: ref(`${ids}203`), connectionRef: ref(`${ids}201`) };
  const deployment = { workspaceId, projectIds: [projectId], networkPolicyRef: ref("network"),
    secretResolverPolicyRef: ref("secret"), endpoints: [{ purpose: "vault", allowedOrigin: "https://vault.dev.sberdevices.ru" }],
    connectorBindings: [{ provider: "jira", ref: ref("qa-jira-binding") },
      { provider: "jira", ref: ref("mm-jira-create-binding") }, { provider: "mattermost", ref: ref("qa-mattermost-binding") }] };
  const project = (value: typeof qa | typeof mm, endpoint: string) => ({ projectId, endpoint,
    integrationBindingRef: value.bindingRef, profileRef: value.profileRef, connectionRef: value.connectionRef });
  const publication = (id: string, provider: string, value: ReturnType<typeof project>) =>
    ({ kind: "CONNECTOR_BINDING", ref: ref(id), document: { provider, projects: [value] } });
  const publications = [{ kind: "SECRET_RESOLVER_POLICY", ref: ref("secret"), document: {} },
    publication("qa-jira-binding", "jira", project(qa, "https://tasks.sberdevices.ru")),
    publication("mm-jira-create-binding", "jira", project(create, "https://tasks.sberdevices.ru")),
    publication("qa-mattermost-binding", "mattermost", project(mm, "https://mm.sberdevices.ru"))];
  mocks.published.mockResolvedValue({ publications });
  const source = { query: vi.fn().mockResolvedValueOnce([{ id: "jira-service", kind: "SERVICE" }])
    .mockResolvedValueOnce([{ semantic_body: { validUntil: new Date(Date.now() + 60000).toISOString() } }])
    .mockResolvedValueOnce([{ id: "mm-service", kind: "SERVICE" }]) };
  const env = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev", AWP_DEV_MATTERMOST_ENABLED: "true",
    AWP_DEV_MM_JIRA_CREATE_ENABLED: "true" };
  const config = await generateDevCorporateVaultConfig(source as never, deployment as never, env, "worker");
  expect(config.connectors).toHaveLength(3);
  expect(config.connectors[1]!.grant.binding.profileRef).toEqual(create.profileRef);
  for (const connector of config.connectors.slice(0, 2)) {
    const routes = connector.grant.binding.routes.filter((route) => route.method === "GET" &&
      (route.match === "EXACT" ? route.path === "/rest/api/2/issue/createmeta" :
        "/rest/api/2/issue/createmeta".startsWith(route.path)));
    expect(routes).toEqual([{ method: "GET", path: "/rest/api/2/issue/", match: "PREFIX", purpose: "CONNECTOR_READ" }]);
  }
  expect(config.connectors[1]!.credentials.every((entry) => entry.credential.mapping.use.profileRef.id === create.profileRef.id)).toBe(true);
  const environment = { profile: "non-local", environmentScope: "NON_PROD", deployment } as never;
  const options = { component: "worker" as const, env };
  expect(parseCorporateVaultConfig(config, environment, publications as never, options).connectors).toHaveLength(3);
  const changed = structuredClone(config);
  changed.connectors[1]!.grant.binding.profileRef = qa.profileRef;
  expect(() => parseCorporateVaultConfig(changed, environment, publications as never, options)).toThrow("CORPORATE_VAULT_CONFIG_INVALID");
  const missing = { ...config, connectors: config.connectors.slice(0, 2) };
  expect(() => parseCorporateVaultConfig(missing, environment, publications as never, options)).toThrow("CORPORATE_VAULT_CONFIG_INVALID");
  const crossCredential = structuredClone(config);
  const credential = crossCredential.connectors[1]!.credentials[0]!;
  credential.credential.mapping.use.profileRef = qa.profileRef;
  credential.approvedMappingHash = pilotContentHash(credential.credential.mapping);
  expect(() => parseCorporateVaultConfig(crossCredential, environment, publications as never, options)).toThrow("CORPORATE_VAULT_CONFIG_INVALID");
});
