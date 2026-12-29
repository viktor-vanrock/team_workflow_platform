import { beforeEach, expect, it, vi } from "vitest";

import { createDevMmAssignRuntime } from "../../../packages/runtime-composition/src/mattermost/dev-mm-assign-runtime.ts";

const mocks = vi.hoisted(() => ({
  authority: vi.fn(),
  published: vi.fn(),
  find: vi.fn(),
  resolve: vi.fn(),
  read: vi.fn(),
}));
vi.mock(
  "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts",
  () => ({ currentDevMmPollAssignAuthority: mocks.authority }),
);
vi.mock("../../../packages/runtime-composition/src/jira/dev-mm-create-published-target.ts", () => ({
  loadDevMmCreatePublishedTarget: mocks.published,
}));
vi.mock("../../../packages/runtime-composition/src/jira/dev-mm-assign-http.ts", () => ({
  createDevMmAssignmentReader: () => mocks.read,
}));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-create-assignee.ts", () => ({
  findDevMmCreateAssignees: mocks.find,
  resolveDevMmCreateAssignee: mocks.resolve,
}));

const principalId = "11111111-1111-4111-8111-111111111111";
const ref = (id: string) => ({ id, version: 1, contentHash: `sha256:${"a".repeat(64)}` as const });
const env = {
  AWP_ENVIRONMENT: "NON_PROD",
  AWP_SUPERADMIN_ENVIRONMENT: "dev",
  AWP_DEV_MATTERMOST_ENABLED: "true",
  AWP_DEV_MM_JIRA_CREATE_ENABLED: "true",
  AWP_DEV_MM_JIRA_ASSIGN_ENABLED: "true",
};
const deployment = {
  workspaceId: "50bd3ab1-059f-418a-82e2-3e6ffb98c59c",
  projectIds: ["014a1180-bd9d-4904-9b77-91e917967aaa"],
  connectorBindings: [
    { provider: "jira", ref: ref("qa-jira-binding") },
    { provider: "jira", ref: ref("mm-jira-create-binding") },
    { provider: "mattermost", ref: ref("qa-mattermost-binding") },
  ],
};
const input = {
  source: {
    isInitialized: true,
    transaction: async (work: (manager: object) => unknown) => await work({}),
  },
  env,
  deployment,
  authorId: "a".repeat(26),
  principalId,
  connectionId: "22222222-2222-4222-8222-222222222222",
  profileRef: ref("0f8d6676-95bd-4fc2-bda8-bf6d9f149106"),
  mappingRef: ref("0f8d6676-95bd-4fc2-bda8-bf6d9f149105"),
  endpoint: "https://tasks.sberdevices.ru",
  transport: vi.fn(),
  renew: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.authority.mockResolvedValue({ state: "ALLOWED", principalId });
  mocks.published.mockResolvedValue({ projectKey: "RNDB2C", requiredLabel: "awp" });
  mocks.find.mockResolvedValue({
    state: "OK",
    candidates: [{ principalId, displayName: "Иван", username: "ivan", jiraBound: true }],
  });
  mocks.resolve.mockResolvedValue({ state: "OK", assignee: { principalId, jiraLogin: "ivan" } });
  mocks.read.mockResolvedValue({ issueKey: "RNDB2C-12", summary: "Task", assignee: "old" });
});

it("prepares only while the actor and published project remain authorized", async () => {
  const runtime = createDevMmAssignRuntime(input as never);
  const result = await runtime.prepare({ issueKey: "RNDB2C-12", assigneeQuery: "Иван" });
  expect(result).toMatchObject({
    state: "READY",
    snapshot: { nextAssignee: "ivan", issueKey: "RNDB2C-12" },
  });
  expect(mocks.published).toHaveBeenCalled();
  expect(input.renew).toHaveBeenCalled();
  mocks.authority.mockResolvedValue({ state: "DENIED" });
  await expect(runtime.prepare({ issueKey: "RNDB2C-12", assigneeQuery: "Иван" })).rejects.toThrow(
    "DEV_MM_ASSIGN_ACCESS_DENIED",
  );
});

it("rechecks the opt-in before every draft authorization", async () => {
  const mutableEnv = { ...env };
  const runtime = createDevMmAssignRuntime({ ...input, env: mutableEnv } as never);
  expect(await runtime.authorizeIn({} as never)).toBe(true);
  mutableEnv.AWP_DEV_MM_JIRA_ASSIGN_ENABLED = "false";
  expect(await runtime.authorizeIn({} as never)).toBe(false);
  await expect(runtime.prepare({ issueKey: "RNDB2C-12", assigneeQuery: "Иван" })).rejects.toThrow(
    "DEV_MM_ASSIGN_ACCESS_DENIED",
  );
});

it("fails closed if publication is unavailable or the feature is off", async () => {
  const runtime = createDevMmAssignRuntime(input as never);
  mocks.published.mockRejectedValue(new Error("PUBLICATION_INVALID"));
  await expect(runtime.prepare({ issueKey: "RNDB2C-12", assigneeQuery: "Иван" })).rejects.toThrow(
    "PUBLICATION_INVALID",
  );
  expect(mocks.read).not.toHaveBeenCalled();
  expect(() =>
    createDevMmAssignRuntime({
      ...input,
      env: { ...env, AWP_DEV_MM_JIRA_CREATE_ENABLED: "false" },
    } as never),
  ).toThrow("DEV_MM_ASSIGN_RUNTIME_CONFIG_INVALID");
  expect(() =>
    createDevMmAssignRuntime({
      ...input,
      env: { ...env, AWP_DEV_MM_JIRA_ASSIGN_ENABLED: "false" },
    } as never),
  ).toThrow("DEV_MM_ASSIGN_RUNTIME_CONFIG_INVALID");
});
