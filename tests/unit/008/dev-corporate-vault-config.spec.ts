import { describe, expect, it, vi } from "vitest";

import { pilotContentHash } from "../../../packages/platform-core/src/index.ts";
import {
  generateDevCorporateVaultConfig,
  devVaultFields,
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
  it.each([
    { ...env, AWP_ENVIRONMENT: "PROD" },
    { ...env, AWP_SUPERADMIN_ENVIRONMENT: "prod" },
  ])("rejects outside dev flags", async (denied) => {
    await expect(generateDevCorporateVaultConfig({} as never, deployment, denied)).rejects.toThrow(
      "DEV_VAULT_CONFIG_ENVIRONMENT_DENIED",
    );
  });
});
