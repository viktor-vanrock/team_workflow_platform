import { expect, it, vi } from "vitest";

import { resolveDevMmCreateAssigneeWithOidc } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-assignee-resolver.ts";

const principalId = "11111111-1111-4111-8111-111111111111";

function fixture(binding: string | null) {
  const query = vi.fn().mockResolvedValueOnce([{ external_principal_id: binding }])
    .mockResolvedValue([{ username: "avivashkin" }]);
  const jiraUserIsActive = vi.fn().mockResolvedValue(true);
  return { query, jiraUserIsActive, input: { manager: { query } as never, workspaceId: "workspace",
    connectionId: "jira", providerNamespace: "jira.local", issuer: "https://issuer.example/realm", principalId,
    authorize: async () => true, jiraUserIsActive } };
}

it("preserves an existing verified binding without falling back to OIDC", async () => {
  const { input, query, jiraUserIsActive } = fixture("explicit-login");
  await expect(resolveDevMmCreateAssigneeWithOidc(input)).resolves.toEqual({ state: "OK",
    assignee: { principalId, jiraLogin: "explicit-login" } });
  expect(query).toHaveBeenCalledTimes(1);
  expect(jiraUserIsActive).not.toHaveBeenCalled();
});

it("checks the authenticated username and Jira account when no binding is available", async () => {
  const { input, jiraUserIsActive } = fixture(null);
  await expect(resolveDevMmCreateAssigneeWithOidc(input)).resolves.toEqual({ state: "OK",
    assignee: { principalId, jiraLogin: "avivashkin" } });
  expect(jiraUserIsActive).toHaveBeenCalledWith("avivashkin");
});

it("does not fall back for an unknown principal or denied caller", async () => {
  const missing = fixture(null);
  missing.query.mockReset().mockResolvedValue([]);
  await expect(resolveDevMmCreateAssigneeWithOidc(missing.input)).resolves.toEqual({ state: "NOT_FOUND" });
  const denied = fixture(null);
  await expect(resolveDevMmCreateAssigneeWithOidc({ ...denied.input, authorize: async () => false }))
    .resolves.toEqual({ state: "DENIED" });
  expect(denied.jiraUserIsActive).not.toHaveBeenCalled();
});
