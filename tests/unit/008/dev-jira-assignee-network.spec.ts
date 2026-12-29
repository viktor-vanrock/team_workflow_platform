import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { RuntimeConfigurationRepository } from "../../../packages/platform-persistence-typeorm/src/index.ts";
import { devBootstrapProjectId } from "../../../tools/deploy/dev-bootstrap-policies.mts";
import { generateDevJiraAssigneeNetworkPolicy, publishDevJiraAssigneeNetworkPolicy } from "../../../tools/deploy/dev-jira-assignee-network.mts";

afterEach(() => vi.restoreAllMocks());

it("publishes only from the exact previous policy and handles repeat publication", async () => {
  const directory = mkdtempSync(join(tmpdir(), "awp-assignee-policy-"));
  const path = join(directory, "workspace.json");
  try {
    writeFileSync(path, JSON.stringify({ tokens: { mode: "CORPORATE" }, network: { mode: "CORPORATE", validUntil: new Date(Date.now() + 600_000).toISOString() },
      session: { policyRef: { id: "identity-policy", version: 1, contentHash: `sha256:${"a".repeat(64)}` },
        browserOrigin: "https://workflow.example.org", callbackUrl: "https://workflow.example.org/api/v1/auth/callback",
        returnPaths: ["/access", "/admin/users", "/projects", "/projects/new"] } }));
    const env = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev", AWP_QA_WITHOUT_PROVIDERS_DEV: "true",
      AWP_WORKSPACE_CONFIG_PATH: path, AWP_DEV_BOOTSTRAP_SSO_CIDRS: "192.0.2.1/32", AWP_DEV_BOOTSTRAP_VAULT_CIDRS: "172.18.0.143/32",
      AWP_DEV_MATTERMOST_ENABLED: "true", AWP_DEV_MM_JIRA_CREATE_ENABLED: "true" };
    const policy = generateDevJiraAssigneeNetworkPolicy(env, true, false);
    let head: { current_version: number; current_hash: string; state: string; kind: string; row_version: number } | undefined;
    const manager = { query: vi.fn(async (sql: string) => sql.includes("FROM identities") ? [{ id: "actor" }]
      : sql.includes("FROM runtime_configuration_headers") && head ? [head] : []) };
    const source = { transaction: async (_isolation: string, callback: (value: unknown) => Promise<unknown>) => await callback(manager) };
    const current = vi.spyOn(RuntimeConfigurationRepository.prototype, "current").mockResolvedValue({ publishedBy: "actor",
      validUntil: policy.validUntil, projectIds: [devBootstrapProjectId], document: policy.previous.document } as never);
    const publish = vi.spyOn(RuntimeConfigurationRepository.prototype, "publish").mockResolvedValue(undefined as never);
    await expect(publishDevJiraAssigneeNetworkPolicy(source as never, env, false)).resolves.toEqual(policy.ref);
    expect(publish).toHaveBeenCalledOnce();
    head = { current_version: policy.ref.version, current_hash: policy.ref.contentHash,
      state: "PUBLISHED", kind: "NETWORK_POLICY", row_version: policy.ref.version };
    current.mockImplementation(async (_manager, _scope, ref) => ({ publishedBy: "actor", validUntil: policy.validUntil,
      projectIds: [devBootstrapProjectId], document: ref.id === policy.ref.id ? policy.document : policy.previous.document }) as never);
    await expect(publishDevJiraAssigneeNetworkPolicy(source as never, env, false)).resolves.toEqual(policy.ref);
    expect(publish).toHaveBeenCalledOnce();
    head = { ...head, current_hash: `sha256:${"f".repeat(64)}` as `sha256:${string}` };
    await expect(publishDevJiraAssigneeNetworkPolicy(source as never, env, false)).rejects.toThrow("DEV_JIRA_ASSIGNEE_NETWORK_CONFLICT");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
