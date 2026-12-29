import { expect, it, vi } from "vitest";

import { resolveDevMmCreateOidcAssignee } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-oidc-assignee.ts";

const principalId = "11111111-1111-4111-8111-111111111111";
function fixture() {
  const query = vi.fn().mockResolvedValue([{ username: "avivashkin" }]);
  const authorize = vi.fn().mockResolvedValue(true);
  const jiraUserIsActive = vi.fn().mockResolvedValue(true);
  return { query, authorize, jiraUserIsActive, input: { manager: { query } as never, workspaceId: "workspace",
    issuer: "https://issuer.example/realm", connectionId: "jira", providerNamespace: "jira.local",
    principalId, authorize, jiraUserIsActive } };
}

it("requires an authenticated unique OIDC username and an active exact Jira account", async () => {
  const { input, query, jiraUserIsActive } = fixture();
  await expect(resolveDevMmCreateOidcAssignee(input)).resolves.toEqual({ state: "OK",
    assignee: { principalId, jiraLogin: "avivashkin" } });
  expect(jiraUserIsActive).toHaveBeenCalledWith("avivashkin");
  expect(query).toHaveBeenCalledTimes(2);
  expect(query.mock.calls[0]![0]).toContain("p.last_authenticated_at IS NOT NULL");
  expect(query.mock.calls[0]![0]).toContain("p.username<>i.subject");
  expect(query.mock.calls[0]![0]).toContain("lower(other.username)=lower(p.username)");
  expect(query.mock.calls[0]![0]).toContain("lower(e.external_principal_id)=lower(p.username)");
});

it("fails closed for missing, invalid, inactive or changed identities", async () => {
  const absent = fixture(); absent.query.mockResolvedValue([]);
  await expect(resolveDevMmCreateOidcAssignee(absent.input)).resolves.toEqual({ state: "UNBOUND" });
  expect(absent.jiraUserIsActive).not.toHaveBeenCalled();
  const inactive = fixture(); inactive.jiraUserIsActive.mockResolvedValue(false);
  await expect(resolveDevMmCreateOidcAssignee(inactive.input)).resolves.toEqual({ state: "UNBOUND" });
  const changed = fixture(); changed.query.mockResolvedValueOnce([{ username: "avivashkin" }]).mockResolvedValueOnce([{ username: "other" }]);
  await expect(resolveDevMmCreateOidcAssignee(changed.input)).resolves.toEqual({ state: "NOT_FOUND" });
});

it("rechecks caller access after the Jira request", async () => {
  const { input, authorize } = fixture();
  authorize.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await expect(resolveDevMmCreateOidcAssignee(input)).resolves.toEqual({ state: "DENIED" });
});

it("rejects a binding or membership change during the Jira request", async () => {
  const { input, query } = fixture();
  query.mockResolvedValueOnce([{ username: "avivashkin" }]).mockResolvedValueOnce([]);
  await expect(resolveDevMmCreateOidcAssignee(input)).resolves.toEqual({ state: "NOT_FOUND" });
});

it("does not use an unscoped connection", async () => {
  const { input, query } = fixture();
  await expect(resolveDevMmCreateOidcAssignee({ ...input, connectionId: "" }))
    .rejects.toThrow("DEV_MM_CREATE_ASSIGNEE_INPUT_INVALID");
  expect(query).not.toHaveBeenCalled();
});
