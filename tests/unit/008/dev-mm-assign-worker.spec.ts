import { beforeEach, expect, it, vi } from "vitest";

import { createDevMmAssignWorker } from "../../../packages/runtime-composition/src/jira/dev-mm-assign-worker.ts";

const mocks = vi.hoisted(() => ({
  claim: vi.fn(),
  acknowledge: vi.fn(),
  load: vi.fn(),
  fail: vi.fn(),
  failDispatched: vi.fn(),
  dispatch: vi.fn(),
  confirm: vi.fn(),
  pins: vi.fn(),
  gate: vi.fn(),
  fence: vi.fn(),
  assign: vi.fn(),
  verify: vi.fn(),
}));
vi.mock(
  "../../../packages/platform-persistence-typeorm/src/command-delivery.store.ts",
  async (original) => ({
    ...(await original<
      typeof import("../../../packages/platform-persistence-typeorm/src/command-delivery.store.ts")
    >()),
    TypeOrmCommandDeliveryStore: class {
      claim = mocks.claim;
      acknowledgeEnqueued = mocks.acknowledge;
      load = mocks.load;
      failUndispatched = mocks.fail;
      fail = mocks.failDispatched;
      markDispatched = mocks.dispatch;
      confirmWith = mocks.confirm;
    },
  }),
);
vi.mock(
  "../../../packages/runtime-composition/src/mattermost/dev-mm-assign-effect-gate.ts",
  () => ({
    revalidateDevMmAssignEffect: mocks.gate,
    createDevMmAssignInvocationFence: mocks.fence,
  }),
);
vi.mock("../../../packages/runtime-composition/src/jira/qa-command-materializer.ts", () => ({
  resolveAndPinQaJiraCommand: mocks.pins,
}));
vi.mock("../../../packages/runtime-composition/src/jira/dev-mm-assign-http.ts", () => ({
  createDevMmAssignHttp: vi.fn(() => mocks.assign),
  createDevMmAssignmentVerifier: vi.fn(() => mocks.verify),
}));

const workspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
const ref = (id: string) => ({ id, version: 1, contentHash: `sha256:${"a".repeat(64)}` });
const bindingRef = ref("0f8d6676-95bd-4fc2-bda8-bf6d9f149107");
const profileRef = ref("0f8d6676-95bd-4fc2-bda8-bf6d9f149106");
const connectionRef = ref("0f8d6676-95bd-4fc2-bda8-bf6d9f149101");
const lease = new Date("2099-01-01T00:00:00Z");
const command = {
  id: "command",
  workspaceId,
  projectId,
  bindingRef,
  profileRef,
  payload: { issueKey: "RNDB2C-1", nextAssignee: "new" },
};
const dispatched = {
  ...command,
  status: "DISPATCHED",
  executionLeaseExpiresAt: lease,
  attemptCount: 1,
};
const env = {
  AWP_ENVIRONMENT: "NON_PROD",
  AWP_SUPERADMIN_ENVIRONMENT: "dev",
  AWP_DEV_MATTERMOST_ENABLED: "true",
  AWP_DEV_MM_JIRA_CREATE_ENABLED: "true",
  AWP_DEV_MM_JIRA_ASSIGN_ENABLED: "true",
};
const deployment = {
  workspaceId,
  projectIds: [projectId],
  connectorBindings: [
    { provider: "jira", ref: ref("qa-jira-binding") },
    { provider: "jira", ref: ref("mm-jira-create-binding") },
    { provider: "mattermost", ref: ref("qa-mattermost-binding") },
  ],
};
const grant = {
  integrationBindingRef: bindingRef,
  binding: {
    provider: "JIRA",
    workspaceId,
    projectId,
    ref: bindingRef,
    profileRef,
    connectionRef,
    endpoint: "https://tasks.sberdevices.ru",
  },
};
const proof = {
  channelId: "channel",
  rootId: "root",
  previewPostId: "preview",
  previewDigest: "digest",
  confirmationPostId: "confirmation",
};
const guard = vi.fn();
const verifyConfirmation = vi.fn();
const revalidateDraft = vi.fn();
const query = vi.fn();
const input = {
  source: { isInitialized: true, query },
  environment: { profile: "non-local", environmentScope: "NON_PROD", deployment },
  env,
  grants: [grant],
  factories: { jiraTransport: vi.fn(() => vi.fn()) },
  commands: {
    guard: { assertCommandAllowed: guard },
    run: vi.fn(async (_command: unknown, work: () => Promise<unknown>) => await work()),
  },
  verifyConfirmation,
  revalidateDraft,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.claim.mockResolvedValue([{ outbox: { id: "outbox" } }]);
  mocks.acknowledge.mockResolvedValue(command);
  mocks.load.mockResolvedValue(command);
  mocks.dispatch.mockResolvedValue(dispatched);
  mocks.confirm.mockResolvedValue({});
  mocks.fail.mockResolvedValue({});
  mocks.failDispatched.mockResolvedValue({});
  mocks.pins.mockResolvedValue({ connectionRef: { id: connectionRef.id, version: connectionRef.version } });
  mocks.gate.mockResolvedValue({
    evaluatedAt: new Date(),
    authorizationBasis: {},
    authorizationBasisHash: "hash",
  });
  mocks.fence.mockReturnValue(vi.fn());
  mocks.assign.mockResolvedValue("ACCEPTED");
  mocks.verify.mockResolvedValue(true);
  guard.mockResolvedValue(undefined);
  verifyConfirmation.mockResolvedValue(proof);
  revalidateDraft.mockResolvedValue(true);
  query.mockResolvedValue([]);
});

it("does not start when assignment is disabled", () => {
  expect(() =>
    createDevMmAssignWorker({
      ...input,
      env: { ...env, AWP_DEV_MM_JIRA_ASSIGN_ENABLED: "false" },
    } as never),
  ).toThrow("DEV_MM_ASSIGN_WORKER_REQUIRED");
});

it("claims only assignment drafts and confirms only after readback", async () => {
  const worker = createDevMmAssignWorker(input as never);
  expect(await worker.dispatcher.run()).toBe(1);
  expect(mocks.claim).toHaveBeenCalledWith(
    expect.any(Date),
    expect.any(Date),
    1,
    ["operational-work-item"],
    expect.objectContaining({ operations: ["request.assign"], mattermostAssignSource: "ONLY" }),
  );
  expect(await worker.commands.run()).toBe(1);
  expect(mocks.dispatch).toHaveBeenCalledBefore(mocks.assign);
  expect(mocks.verify).toHaveBeenCalledBefore(mocks.confirm);
  expect(mocks.confirm).toHaveBeenCalledWith(
    expect.anything(),
    { issueKey: "RNDB2C-1", assignee: "new" },
    expect.any(Date),
    expect.any(Function),
    { attemptCount: 1, leaseExpiresAt: lease },
  );
});

it("does not dispatch without confirmation or when the target changes", async () => {
  const worker = createDevMmAssignWorker(input as never);
  verifyConfirmation.mockResolvedValueOnce(null);
  await worker.dispatcher.run();
  expect(await worker.commands.run()).toBe(1);
  expect(mocks.fail).toHaveBeenCalledOnce();
  expect(mocks.dispatch).not.toHaveBeenCalled();
  revalidateDraft.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await worker.dispatcher.run();
  expect(await worker.commands.run()).toBe(0);
  expect(mocks.assign).not.toHaveBeenCalled();
  expect(mocks.confirm).not.toHaveBeenCalled();
});

it("rejects a resolved connection that differs from the configured grant", async () => {
  mocks.pins.mockResolvedValue({ connectionRef: { id: connectionRef.id, version: connectionRef.version + 1 } });
  const worker = createDevMmAssignWorker(input as never);
  await worker.dispatcher.run();
  expect(await worker.commands.run()).toBe(0);
  expect(mocks.dispatch).not.toHaveBeenCalled();
  expect(mocks.assign).not.toHaveBeenCalled();
});

it.each(["AMBIGUOUS", "REJECTED"])("never retries or confirms %s outcomes", async (result) => {
  mocks.assign.mockResolvedValue(result);
  const worker = createDevMmAssignWorker(input as never);
  await worker.dispatcher.run();
  expect(await worker.commands.run()).toBe(0);
  expect(mocks.assign).toHaveBeenCalledOnce();
  expect(mocks.verify).not.toHaveBeenCalled();
  expect(mocks.confirm).not.toHaveBeenCalled();
});

it("does not confirm when readback fails", async () => {
  mocks.verify.mockResolvedValue(false);
  const worker = createDevMmAssignWorker(input as never);
  await worker.dispatcher.run();
  expect(await worker.commands.run()).toBe(0);
  expect(mocks.assign).toHaveBeenCalledOnce();
  expect(mocks.confirm).not.toHaveBeenCalled();
});
