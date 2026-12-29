import { beforeEach, expect, it, vi } from "vitest";

import { createDevMmCreateRuntimeSkills } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-runtime-skills.ts";
import { devQaProjectId, devQaWorkspaceId } from "../../../packages/runtime-composition/src/pilot/dev-qa-config.ts";

const mocks = vi.hoisted(() => ({ authority: vi.fn(), find: vi.fn() }));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts", () => ({
  currentDevMmPollCreateAuthority: mocks.authority,
}));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-create-assignee.ts", () => ({
  findDevMmCreateAssignees: mocks.find,
}));

const principalId = "11111111-1111-4111-8111-111111111111";
const connectionId = "22222222-2222-4222-8222-222222222222";
const authorId = "abcdefghijklmnopqrstuvwxyz";
const manager = { query: vi.fn() };

function fixture() {
  const transaction = vi.fn(async (work: (value: typeof manager) => Promise<unknown>) => await work(manager));
  const renew = vi.fn();
  const options = vi.fn().mockResolvedValue({ projectKey: "TEST", priorities: [{ id: "1", name: "High" }] });
  const input = { source: { transaction } as never, env: {}, authorId, principalId,
    connectionId, providerNamespace: "jira.local", options, renew };
  return { input, transaction, renew, options };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.authority.mockResolvedValue({ state: "ALLOWED", principalId });
  mocks.find.mockResolvedValue({ state: "OK", candidates: [] });
  manager.query.mockResolvedValue([]);
});

it("reads only the bound author's latest creation status and rechecks authority", async () => {
  const { input } = fixture();
  const skill = createDevMmCreateRuntimeSkills(input)[2]!;
  manager.query.mockResolvedValueOnce([{ state: "CREATED", jira_issue_key: "RNDB2C-123" }]);
  await expect(skill.execute({})).resolves.toEqual({ state: "CREATED", issueKey: "RNDB2C-123" });
  expect(manager.query).toHaveBeenCalledWith(expect.stringContaining("principal_id=$3 AND author_mm_user_id=$4"),
    [devQaWorkspaceId, devQaProjectId, principalId, authorId]);
  expect(mocks.authority).toHaveBeenCalledTimes(2);
  manager.query.mockResolvedValueOnce([{ state: "AMBIGUOUS", jira_issue_key: "RNDB2C-123" }]);
  await expect(skill.execute({})).resolves.toEqual({ state: "AMBIGUOUS" });
  manager.query.mockResolvedValueOnce([{ state: "CONFIRMED", jira_issue_key: null }]);
  await expect(skill.execute({})).resolves.toEqual({ state: "QUEUED" });
});

it("does not disclose status when access is revoked or the result is inconsistent", async () => {
  const { input } = fixture();
  const skill = createDevMmCreateRuntimeSkills(input)[2]!;
  manager.query.mockResolvedValueOnce([{ state: "CREATED", jira_issue_key: "RNDB2C-123" }]);
  mocks.authority.mockResolvedValueOnce({ state: "ALLOWED", principalId }).mockResolvedValueOnce({ state: "DENIED" });
  await expect(skill.execute({})).rejects.toThrow("ACCESS_DENIED");
  manager.query.mockResolvedValueOnce([{ state: "CREATED", jira_issue_key: "OTHER-1" }]);
  await expect(skill.execute({})).rejects.toThrow("STATUS_INVALID");
  await expect(skill.execute({ principalId: connectionId })).rejects.toThrow("SKILL_INPUT_INVALID");
});

it("checks creation authority for the bound author before and after metadata access", async () => {
  const { input, options, renew } = fixture();
  const skill = createDevMmCreateRuntimeSkills(input)[0]!;
  await expect(skill.execute({})).resolves.toEqual({ projectKey: "TEST", priorities: [{ id: "1", name: "High" }] });
  expect(mocks.authority).toHaveBeenCalledTimes(2);
  expect(mocks.authority).toHaveBeenCalledWith(manager, input.env, authorId, ["INTERNAL"]);
  expect(renew).toHaveBeenCalledTimes(2);
  expect(options).toHaveBeenCalledTimes(1);
});

it("does not disclose metadata when the identity changes or creation permission is revoked", async () => {
  const { input, options } = fixture();
  const skill = createDevMmCreateRuntimeSkills(input)[0]!;
  mocks.authority.mockResolvedValueOnce({ state: "ALLOWED", principalId: connectionId });
  await expect(skill.execute({})).rejects.toThrow("ACCESS_DENIED");
  expect(options).not.toHaveBeenCalled();
  mocks.authority.mockResolvedValueOnce({ state: "ALLOWED", principalId }).mockResolvedValueOnce({ state: "DENIED" });
  await expect(skill.execute({})).rejects.toThrow("ACCESS_DENIED");
});

it("queries only the configured workspace and Jira identity namespace", async () => {
  const { input } = fixture();
  const skill = createDevMmCreateRuntimeSkills(input)[1]!;
  await expect(skill.execute({ query: "Иван" })).resolves.toEqual({ state: "OK", candidates: [] });
  expect(mocks.find).toHaveBeenCalledWith(expect.objectContaining({ manager, workspaceId: devQaWorkspaceId,
    connectionId, providerNamespace: input.providerNamespace, query: "Иван" }));
  const authorization = mocks.find.mock.calls[0]![0].authorize as () => Promise<boolean>;
  await expect(authorization()).resolves.toBe(true);
  mocks.authority.mockResolvedValue({ state: "DENIED" });
  await expect(authorization()).resolves.toBe(false);
});

it("rejects invalid binding configuration before consulting data", () => {
  const { input } = fixture();
  expect(() => createDevMmCreateRuntimeSkills({ ...input, connectionId: "invalid" })).toThrow("CONFIG_INVALID");
  expect(mocks.authority).not.toHaveBeenCalled();
});
