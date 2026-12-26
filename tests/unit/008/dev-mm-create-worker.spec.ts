import { beforeEach, describe, expect, it, vi } from "vitest";

import { createDevMmCreateWorker } from "../../../packages/runtime-composition/src/jira/dev-mm-create-worker.ts";

const mocks = vi.hoisted(() => ({
  claim: vi.fn(), acknowledge: vi.fn(), load: vi.fn(), fail: vi.fn(), failDispatched: vi.fn(), dispatch: vi.fn(), confirm: vi.fn(),
  ensure: vi.fn(), effectClaim: vi.fn(), pins: vi.fn(), gate: vi.fn(), fence: vi.fn(), create: vi.fn(), verify: vi.fn(),
}));
vi.mock("../../../packages/platform-persistence-typeorm/src/command-delivery.store.ts", async (original) => ({
  ...(await original<typeof import("../../../packages/platform-persistence-typeorm/src/command-delivery.store.ts")>()),
  TypeOrmCommandDeliveryStore: class {
    claim = mocks.claim; acknowledgeEnqueued = mocks.acknowledge; load = mocks.load;
    failUndispatched = mocks.fail; fail = mocks.failDispatched; markDispatched = mocks.dispatch; confirmWith = mocks.confirm;
  },
}));
vi.mock("../../../packages/connector-jira-persistence-typeorm/src/jira-effect.repository.ts", () => ({
  JiraEffectRepository: class { ensure = mocks.ensure; claim = mocks.effectClaim; },
}));
vi.mock("../../../packages/connector-jira-persistence-typeorm/src/request-create.persistence.ts", () => ({
  PersistentJiraRequestCreatePort: class { assertScope = vi.fn(); lookup = vi.fn(); create = vi.fn(); observe = vi.fn(); },
  PersistentJiraRequestSubEffectStore: class {},
}));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-create-effect-gate.ts", () => ({
  revalidateDevMmCreateCommandEffect: mocks.gate, createDevMmCreateInvocationFence: mocks.fence,
}));
vi.mock("../../../packages/runtime-composition/src/jira/qa-command-materializer.ts", () => ({
  resolveAndPinQaJiraCommand: mocks.pins,
}));
vi.mock("../../../packages/runtime-composition/src/jira/qa-operational-broker.ts", () => ({
  createQaJiraPinnedRequestCreatePort: vi.fn(() => ({})),
}));
vi.mock("../../../packages/runtime-composition/src/jira/dev-mm-create-effect.ts", () => ({
  createDevMmJiraEffect: vi.fn(() => mocks.create),
}));
vi.mock("../../../packages/runtime-composition/src/jira/dev-mm-create-observation-http.ts", () => ({
  createDevMmCreatedIssueVerifier: vi.fn(() => mocks.verify),
}));

const workspaceId = "50bd3ab1-059f-418a-82e2-3e6ffb98c59c";
const projectId = "014a1180-bd9d-4904-9b77-91e917967aaa";
const ref = (id: string) => ({ id, version: 1, contentHash: `sha256:${"a".repeat(64)}` });
const bindingRef = ref("0f8d6676-95bd-4fc2-bda8-bf6d9f149107");
const profileRef = ref("0f8d6676-95bd-4fc2-bda8-bf6d9f149106");
const connectionRef = ref("0f8d6676-95bd-4fc2-bda8-bf6d9f149101");
const lease = new Date("2099-01-01T00:00:00Z");
const command = { id: "command", workspaceId, projectId, bindingRef, profileRef, capability: { operation: "request.create" },
  source: { mattermostCreateDraftId: "77777777-7777-4777-8777-777777777777" },
  payload: { projectKey: "RNDB2C", fields: {} }, effectIdempotencyKey: "effect", targetHash: "target", payloadHash: "payload" };
const dispatched = { ...command, status: "DISPATCHED", executionLeaseExpiresAt: lease, attemptCount: 1 };
const env = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev", AWP_DEV_MATTERMOST_ENABLED: "true",
  AWP_DEV_MM_JIRA_CREATE_ENABLED: "true" };
const deployment = { workspaceId, projectIds: [projectId], connectorBindings: [
  { provider: "jira", ref: ref("qa-jira-binding") }, { provider: "jira", ref: ref("mm-jira-create-binding") },
  { provider: "mattermost", ref: ref("qa-mattermost-binding") },
] };
const grant = { integrationBindingRef: bindingRef, binding: { provider: "JIRA", workspaceId, projectId,
  ref: bindingRef, profileRef, connectionRef, endpoint: "https://tasks.sberdevices.ru" } };
const proof = { channelId: "channel", previewPostId: "preview", previewDigest: "digest", confirmationPostId: "confirmation" };
const guard = vi.fn();
const verifyConfirmation = vi.fn();
const revalidateDraft = vi.fn();
const query = vi.fn();
const input = { source: { isInitialized: true, query }, environment: { profile: "non-local", environmentScope: "NON_PROD", deployment },
  env, grants: [grant], factories: { jiraTransport: vi.fn(() => vi.fn()) },
  commands: { guard: { assertCommandAllowed: guard }, run: vi.fn(async (_command: unknown, work: () => Promise<unknown>) => await work()) },
  verifyConfirmation, revalidateDraft };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.claim.mockResolvedValue([{ outbox: { id: "outbox" } }]);
  mocks.acknowledge.mockResolvedValue(command); mocks.load.mockResolvedValue(command);
  mocks.dispatch.mockResolvedValue(dispatched); mocks.confirm.mockResolvedValue({}); mocks.fail.mockResolvedValue({});
  mocks.ensure.mockResolvedValue({}); mocks.effectClaim.mockResolvedValue({});
  mocks.pins.mockResolvedValue({ connectionRef, profileRef });
  mocks.gate.mockResolvedValue({ evaluatedAt: new Date(), authorizationBasis: {}, authorizationBasisHash: "hash" });
  mocks.fence.mockReturnValue(vi.fn()); mocks.create.mockResolvedValue({ issueKey: "RNDB2C-1" });
  mocks.verify.mockResolvedValue(true); guard.mockResolvedValue(undefined);
  verifyConfirmation.mockResolvedValue(proof); revalidateDraft.mockResolvedValue(true);
  query.mockResolvedValue([]); mocks.failDispatched.mockResolvedValue({});
});

describe("Mattermost create worker", () => {
  it("claims only Mattermost commands and confirms after Jira read-back", async () => {
    const worker = createDevMmCreateWorker(input as never);
    expect(await worker.dispatcher.run()).toBe(1);
    expect(mocks.claim).toHaveBeenCalledWith(expect.any(Date), expect.any(Date), 1, ["operational-work-item"],
      expect.objectContaining({ mattermostCreateSource: "ONLY" }));
    expect(await worker.commands.run()).toBe(1);
    expect(mocks.fence).toHaveBeenCalledWith(expect.objectContaining({ command, verifiedConfirmation: proof }));
    expect(mocks.dispatch).toHaveBeenCalledBefore(mocks.create);
    expect(mocks.verify).toHaveBeenCalledBefore(mocks.confirm);
    expect(mocks.confirm).toHaveBeenCalledWith(expect.anything(), { issueKey: "RNDB2C-1" }, expect.any(Date),
      expect.any(Function), { attemptCount: 1, leaseExpiresAt: lease });
  });
  it("does not accumulate acknowledged commands or claim concurrently", async () => {
    let release!: (value: { outbox: { id: string } }[]) => void;
    mocks.claim.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    const worker = createDevMmCreateWorker(input as never);
    const first = worker.dispatcher.run();
    expect(await worker.dispatcher.run()).toBe(0);
    release([{ outbox: { id: "outbox" } }]);
    expect(await first).toBe(1);
    expect(await worker.dispatcher.run()).toBe(0);
    expect(mocks.claim).toHaveBeenCalledTimes(1);
    expect(await worker.commands.run()).toBe(1);
    expect(await worker.dispatcher.run()).toBe(1);
  });
  it("does not reclaim or process another command while verification is running", async () => {
    let release!: (value: typeof proof) => void;
    verifyConfirmation.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    const worker = createDevMmCreateWorker(input as never);
    await worker.dispatcher.run();
    const current = worker.commands.run();
    await vi.waitFor(() => expect(verifyConfirmation).toHaveBeenCalledOnce());
    expect(await worker.dispatcher.run()).toBe(0);
    expect(await worker.commands.run()).toBe(0);
    expect(mocks.claim).toHaveBeenCalledTimes(1);
    release(proof);
    expect(await current).toBe(1);
    expect(await worker.dispatcher.run()).toBe(1);
  });
  it("does not invoke Jira when confirmation or the draft is invalid", async () => {
    verifyConfirmation.mockResolvedValue(null);
    const worker = createDevMmCreateWorker(input as never);
    await worker.dispatcher.run();
    expect(await worker.commands.run()).toBe(1);
    expect(mocks.fail).toHaveBeenCalledOnce();
    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });
  it("defers without marking NOT_SENT if confirmation verification is unavailable", async () => {
    verifyConfirmation.mockRejectedValue(new Error("DEV_MM_CREATE_CONFIRMATION_UNAVAILABLE"));
    const worker = createDevMmCreateWorker(input as never);
    await worker.dispatcher.run();
    expect(await worker.commands.run()).toBe(0);
    expect(mocks.fail).not.toHaveBeenCalled();
    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });
  it("does not confirm if read-back fails or admission is denied", async () => {
    mocks.verify.mockResolvedValue(false);
    const worker = createDevMmCreateWorker(input as never);
    await worker.dispatcher.run();
    expect(await worker.commands.run()).toBe(0);
    expect(mocks.confirm).not.toHaveBeenCalled();
    guard.mockRejectedValueOnce(new Error("denied"));
    await worker.dispatcher.run();
    expect(await worker.commands.run()).toBe(0);
    expect(mocks.dispatch).toHaveBeenCalledTimes(1);
  });
  it("marks only expired Mattermost attempts ambiguous without retrying Jira", async () => {
    query.mockResolvedValue([{ workspace_id: workspaceId, project_id: projectId, command_id: "command" }]);
    const worker = createDevMmCreateWorker(input as never);
    expect(await worker.recovery.run()).toBe(1);
    expect(query).toHaveBeenCalledWith(expect.stringContaining("mattermostCreateDraftId"), [workspaceId, [projectId], expect.any(Date), null]);
    expect(mocks.failDispatched).toHaveBeenCalledWith({ workspaceId, projectId, commandId: "command" },
      "DEV_MM_CREATE_OUTCOME_AMBIGUOUS", expect.any(Date), expect.any(Function));
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });
  it("continues past failed recovery rows and wraps after the last page", async () => {
    const firstId = "11111111-1111-4111-8111-111111111111";
    const secondId = "22222222-2222-4222-8222-222222222222";
    query.mockResolvedValueOnce([{ workspace_id: workspaceId, project_id: projectId, command_id: firstId }])
      .mockResolvedValueOnce([{ workspace_id: workspaceId, project_id: projectId, command_id: secondId }])
      .mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    mocks.failDispatched.mockRejectedValueOnce(new Error("conflict"));
    const worker = createDevMmCreateWorker(input as never);
    expect(await worker.recovery.run()).toBe(0);
    expect(await worker.recovery.run()).toBe(1);
    expect(await worker.recovery.run()).toBe(0);
    expect(await worker.recovery.run()).toBe(0);
    expect(query.mock.calls.map((call) => call[1][3])).toEqual([null, firstId, secondId, null]);
    expect(mocks.create).not.toHaveBeenCalled();
  });
});
