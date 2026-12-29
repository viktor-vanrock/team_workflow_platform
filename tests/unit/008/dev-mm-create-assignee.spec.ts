import { expect, it, vi } from "vitest";

import { findDevMmCreateAssignees, resolveDevMmCreateAssignee } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-assignee.ts";

const principalId = "11111111-1111-4111-8111-111111111111";
function fixture(rows: unknown[] = []) {
  const query = vi.fn().mockResolvedValue(rows);
  const authorize = vi.fn().mockResolvedValue(true);
  return { query, authorize, input: { manager: { query } as never, workspaceId: "workspace",
    connectionId: "jira", providerNamespace: "jira-instance", query: "Ива", authorize } };
}

it("returns AWP users separately from their Jira binding status", async () => {
  const { input, query } = fixture([{ principal_id: principalId, display_name: "Иван Иванов",
    username: "ivan", binding_count: 0 }]);
  await expect(findDevMmCreateAssignees(input)).resolves.toEqual({ state: "OK", candidates: [
    { principalId, displayName: "Иван Иванов", username: "ivan", jiraBound: false },
  ] });
  expect(query.mock.calls[0]![1]).toEqual(["workspace", "jira", "jira-instance", "Ива"]);
  expect(query.mock.calls[0]![0]).toContain("state='VERIFIED'");
});

it("treats no matching AWP users as an empty result", async () => {
  await expect(findDevMmCreateAssignees(fixture().input)).resolves.toEqual({ state: "OK", candidates: [] });
});

it("does not disclose results if creation access is denied or revoked", async () => {
  const first = fixture();
  first.authorize.mockResolvedValue(false);
  await expect(findDevMmCreateAssignees(first.input)).resolves.toEqual({ state: "DENIED" });
  expect(first.query).not.toHaveBeenCalled();
  const second = fixture();
  second.authorize.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await expect(findDevMmCreateAssignees(second.input)).resolves.toEqual({ state: "DENIED" });
});

it("rejects ambiguous bindings and refuses silently truncated candidate lists", async () => {
  const row = { principal_id: principalId, display_name: "Имя", username: "user", binding_count: 2 };
  await expect(findDevMmCreateAssignees(fixture([row]).input)).rejects.toThrow("DEV_MM_CREATE_ASSIGNEE_RESPONSE_INVALID");
  await expect(findDevMmCreateAssignees(fixture(Array.from({ length: 11 }, () => row)).input))
    .resolves.toEqual({ state: "TOO_MANY" });
});

it("rejects short or control-character queries", async () => {
  for (const query of ["И", "Имя\n"]) {
    const { input, authorize } = fixture();
    await expect(findDevMmCreateAssignees({ ...input, query })).rejects.toThrow("DEV_MM_CREATE_ASSIGNEE_INPUT_INVALID");
    expect(authorize).not.toHaveBeenCalled();
  }
});

it("resolves only a verified Jira binding for an active AWP user", async () => {
  const { input } = fixture([{ external_principal_id: "ivan" }]);
  await expect(resolveDevMmCreateAssignee({ ...input, principalId })).resolves.toEqual({
    state: "OK", assignee: { principalId, jiraLogin: "ivan" },
  });
});

it("distinguishes missing AWP users from missing verified Jira bindings", async () => {
  await expect(resolveDevMmCreateAssignee({ ...fixture().input, principalId })).resolves.toEqual({ state: "NOT_FOUND" });
  await expect(resolveDevMmCreateAssignee({ ...fixture([{ external_principal_id: null }]).input, principalId }))
    .resolves.toEqual({ state: "UNBOUND" });
});

it("rejects multiple bindings and checks access again after resolving", async () => {
  const multiple = fixture([{ external_principal_id: "one" }, { external_principal_id: "two" }]);
  await expect(resolveDevMmCreateAssignee({ ...multiple.input, principalId }))
    .rejects.toThrow("DEV_MM_CREATE_ASSIGNEE_RESPONSE_INVALID");
  const revoked = fixture([{ external_principal_id: "ivan" }]);
  revoked.authorize.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await expect(resolveDevMmCreateAssignee({ ...revoked.input, principalId })).resolves.toEqual({ state: "DENIED" });
});
