import { beforeEach, expect, it, vi } from "vitest";

import { createDevMmCreateRuntime } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-runtime.ts";

const mocks = vi.hoisted(() => ({ authority: vi.fn(), published: vi.fn(), metadata: vi.fn(),
  find: vi.fn(), resolve: vi.fn() }));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts", () => ({
  currentDevMmPollCreateAuthority: mocks.authority,
}));
vi.mock("../../../packages/runtime-composition/src/jira/dev-mm-create-published-target.ts", () => ({
  loadDevMmCreatePublishedTarget: mocks.published,
}));
vi.mock("../../../packages/runtime-composition/src/jira/dev-mm-create-metadata-http.ts", () => ({
  createDevMmCreateMetadataHttp: () => mocks.metadata,
}));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-create-assignee.ts", () => ({
  findDevMmCreateAssignees: mocks.find, resolveDevMmCreateAssignee: mocks.resolve,
}));

const workspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
const principalId = "11111111-1111-4111-8111-111111111111";
const connectionId = "22222222-2222-4222-8222-222222222222";
const ref = (id: string) => ({ id, version: 1, contentHash: `sha256:${"a".repeat(64)}` as const });
const target = { projectId: "123", projectKey: "RNDB2C", issueTypeId: "456", requiredLabel: "awp", fixedFields: {} };
const env = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev", AWP_DEV_MATTERMOST_ENABLED: "true",
  AWP_DEV_MM_JIRA_CREATE_ENABLED: "true" };
const deployment = { workspaceId, projectIds: [projectId], connectorBindings: [
  { provider: "jira", ref: ref("qa-jira-binding") }, { provider: "jira", ref: ref("mm-jira-create-binding") },
  { provider: "mattermost", ref: ref("qa-mattermost-binding") },
] };
const manager = { query: vi.fn() };
const renew = vi.fn();
const input = { source: { isInitialized: true, transaction: async (work: (manager: object) => unknown) => await work(manager) },
  env, deployment, authorId: "a".repeat(26), principalId, connectionId, providerNamespace: "jira.local",
  profileRef: ref("0f8d6676-95bd-4fc2-bda8-bf6d9f149106"),
  mappingRef: ref("0f8d6676-95bd-4fc2-bda8-bf6d9f149105"), endpoint: "https://tasks.sberdevices.ru",
  transport: vi.fn(), renew };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.authority.mockResolvedValue({ state: "ALLOWED", principalId });
  mocks.published.mockResolvedValue(target);
  mocks.metadata.mockResolvedValue({ projectKey: "RNDB2C", priorities: [{ id: "7", name: "Высокий" }] });
  mocks.find.mockResolvedValue({ state: "OK", candidates: [{ principalId, displayName: "Иван", username: "ivan", jiraBound: true }] });
  mocks.resolve.mockResolvedValue({ state: "OK", assignee: { principalId, jiraLogin: "ivan" } });
});

it("prepares and revalidates using current published target and AWP identity without priority metadata", async () => {
  const runtime = createDevMmCreateRuntime(input as never);
  expect(await runtime.readSkills[0]!.execute({})).toEqual({ projectKey: "RNDB2C", priorities: [] });
  expect(await runtime.proposal.skill.execute({ summary: "Название", description: "Описание", assigneeQuery: "Иван" }))
    .toEqual({ state: "PREVIEW_REQUIRED", assigneeState: "SELECTED" });
  const draft = runtime.proposal.proposal();
  expect(draft).toMatchObject({ projectKey: "RNDB2C", fields: { labels: ["awp"], assignee: { name: "ivan" } } });
  expect(await runtime.revalidate(draft)).toBe(true);
  expect(mocks.metadata).not.toHaveBeenCalled();
  expect(input.transport).not.toHaveBeenCalled();
  expect(mocks.resolve).toHaveBeenCalledWith(expect.objectContaining({ connectionId, principalId }));
  expect(renew).toHaveBeenCalled();
});

it("rejects publication changes and revoked create access", async () => {
  const runtime = createDevMmCreateRuntime(input as never);
  mocks.published.mockResolvedValueOnce(target).mockResolvedValueOnce({ ...target, requiredLabel: "other" });
  await expect(runtime.readSkills[0]!.execute({})).rejects.toThrow("DEV_MM_CREATE_TARGET_CHANGED");
  mocks.authority.mockResolvedValue({ state: "DENIED" });
  await expect(runtime.readSkills[0]!.execute({})).rejects.toThrow("DEV_MM_CREATE_ACCESS_DENIED");
});

it("resolves an authenticated OIDC login and rechecks it before dispatch", async () => {
  mocks.resolve.mockResolvedValue({ state: "UNBOUND" });
  manager.query.mockResolvedValue([{ username: "ivan" }]);
  const transport = vi.fn(async () => new Response(JSON.stringify({ name: "ivan", active: true }), { status: 200 }));
  const runtime = createDevMmCreateRuntime({ ...input, transport, identityIssuer: "https://issuer.example/realm" } as never);
  await expect(runtime.proposal.skill.execute({ summary: "Название", description: "Описание", assigneeQuery: "Иван" }))
    .resolves.toEqual({ state: "PREVIEW_REQUIRED", assigneeState: "SELECTED" });
  const draft = runtime.proposal.proposal();
  expect(draft).toMatchObject({ fields: { assignee: { name: "ivan" } } });
  await expect(runtime.revalidate(draft)).resolves.toBe(true);
  expect(transport).toHaveBeenCalledTimes(2);
  expect(transport).toHaveBeenCalledWith(expect.objectContaining({
    href: "https://tasks.sberdevices.ru/rest/api/2/user?username=ivan",
  }), expect.anything());
  transport.mockImplementation(async () => new Response(JSON.stringify({ name: "ivan", active: false }), { status: 200 }));
  await expect(runtime.revalidate(draft)).resolves.toBe(false);
});

it("fails closed when the feature is disabled", () => {
  expect(() => createDevMmCreateRuntime({ ...input, env: { ...env, AWP_DEV_MM_JIRA_CREATE_ENABLED: "false" } } as never))
    .toThrow("DEV_MM_CREATE_RUNTIME_CONFIG_INVALID");
});
