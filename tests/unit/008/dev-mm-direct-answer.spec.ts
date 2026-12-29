import { expect, it, vi } from "vitest";

import { devMattermostChannelId } from "../../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import { answerDevMmDirect } from "../../../packages/runtime-composition/src/mattermost/dev-mm-direct-answer.ts";
import { isDevMmDirectChannelActive } from "../../../packages/runtime-composition/src/mattermost/dev-mm-direct-authority.ts";
import { answerDevMmThread } from "../../../packages/runtime-composition/src/mattermost/dev-mm-thread-answer.ts";

vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-thread-answer.ts", () => ({ answerDevMmThread: vi.fn() }));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-direct-authority.ts", () => ({ isDevMmDirectChannelActive: vi.fn() }));

const principalId = "11111111-1111-4111-8111-111111111111";
const item = { authorId: "a".repeat(26), channelId: "b".repeat(26), principalId, postId: "c".repeat(26), anchorPostId: "d".repeat(26) };
const lease = { owner: principalId, fence: "1", initialized: true, anchorPostId: null };
const rootId = "e".repeat(26);
const botId = "f".repeat(26);
const rootMessage = "сколько задач у Иванова";

function fixture() {
  vi.mocked(answerDevMmThread).mockReset().mockResolvedValue({ state: "ANSWER", text: "3 задачи" });
  vi.mocked(isDevMmDirectChannelActive).mockReset().mockResolvedValue(true);
  const store = { renew: vi.fn(async () => {}), hasDeliveredThreadRoot: vi.fn(async () => true),
    hasDeliveredDirectInput: vi.fn(async () => true), threadChoice: vi.fn(async () => ({ state: "NONE" as const })) };
  const context = [
    { postId: rootId, role: "USER" as const, rootId: "", message: rootMessage },
    { postId: botId, role: "BOT" as const, rootId: "", message: "3 задачи QA-1", origin: { sourceKind: "DIRECT" as const, sourcePostId: rootId } },
    { postId: item.postId, role: "USER" as const, rootId: "", message: "какой статус?" },
  ];
  const classify = vi.fn(async () => ({ intent: "ASSIGNED_PERSON", name: "Иванова", operation: "COUNT" }));
  const planDirect = vi.fn(async () => ({ action: "STATUS" as const, sourceIndex: 1, taskKey: "QA-1",
    classification: { intent: "ASSIGNED_PERSON" as const, name: "Иванова", operation: "COUNT" as const } }));
  const source = { transaction: async (callback: (manager: object) => Promise<unknown>) => await callback({}) };
  return { store, classify, planDirect, input: { source: source as never, env: {}, store, lease, item, context, classify, planDirect,
    fetchPublicPage: vi.fn(), readIdentity: vi.fn(async () => null) } };
}

it("resolves an earlier private bot response only through its confirmed user source", async () => {
  const { input, store, classify, planDirect } = fixture();
  expect(await answerDevMmDirect(input)).toEqual({ state: "ANSWER", text: "3 задачи", origin: { sourceKind: "DIRECT", sourcePostId: rootId } });
  expect(store.hasDeliveredDirectInput).toHaveBeenCalledWith(lease, item, rootId);
  expect(answerDevMmThread).toHaveBeenCalledWith(expect.objectContaining({ rootMessage, message: "какой статус?", action: "STATUS", contextTaskKey: "QA-1" }));
  expect(classify).not.toHaveBeenCalled();
  expect(planDirect).toHaveBeenCalledOnce();
});

it("never accepts an undelivered source or an invented model task key", async () => {
  const { input, store, planDirect } = fixture();
  store.hasDeliveredDirectInput.mockResolvedValue(false);
  expect((await answerDevMmDirect(input))).toMatchObject({ text: expect.stringContaining("Уточните") });
  expect(answerDevMmThread).not.toHaveBeenCalled();
  store.hasDeliveredDirectInput.mockResolvedValue(true);
  planDirect.mockResolvedValue({ action: "STATUS", sourceIndex: 1, taskKey: "QA-99",
    classification: { intent: "ASSIGNED_PERSON", name: "Иванова", operation: "COUNT" } });
  expect((await answerDevMmDirect(input))).toMatchObject({ text: expect.stringContaining("Уточните") });
  expect(answerDevMmThread).not.toHaveBeenCalled();
});

it("rejects a person invented by the dialogue planner", async () => {
  const { input, planDirect } = fixture();
  planDirect.mockResolvedValue({ action: "STATUS", sourceIndex: 1, taskKey: "QA-1",
    classification: { intent: "ASSIGNED_PERSON", name: "Петрова", operation: "COUNT" } } as never);
  expect(await answerDevMmDirect(input)).toMatchObject({ text: expect.stringContaining("Уточните") });
  expect(answerDevMmThread).not.toHaveBeenCalled();
});

it("reports model unavailability without asking for the person again", async () => {
  const { input, planDirect } = fixture();
  planDirect.mockResolvedValue({ action: "UNAVAILABLE" } as never);
  expect(await answerDevMmDirect(input)).toMatchObject({ text: expect.stringContaining("Попробуйте ещё раз позже") });
  expect(answerDevMmThread).not.toHaveBeenCalled();
});

it("does not send private history or a source question to Hermes after access is revoked", async () => {
  const denied = fixture();
  vi.mocked(isDevMmDirectChannelActive).mockResolvedValue(false);
  expect((await answerDevMmDirect(denied.input))).toMatchObject({ text: expect.stringContaining("Уточните") });
  expect(denied.planDirect).not.toHaveBeenCalled();
  const revoked = fixture();
  vi.mocked(isDevMmDirectChannelActive).mockResolvedValueOnce(true).mockResolvedValue(false);
  await answerDevMmDirect(revoked.input);
  expect(revoked.classify).not.toHaveBeenCalled();
});

it("handles a self-contained person request without reusing old context", async () => {
  const { input, planDirect } = fixture();
  input.context[2]!.message = "сколько задач у Иванова";
  planDirect.mockResolvedValue({ action: "INDEPENDENT", classification: { intent: "ASSIGNED_PERSON", name: "Иванова", operation: "COUNT" } } as never);
  expect(await answerDevMmDirect(input)).toEqual({ state: "ANSWER", text: "3 задачи", origin: { sourceKind: "DIRECT", sourcePostId: item.postId } });
  expect(answerDevMmThread).toHaveBeenCalledWith(expect.objectContaining({ rootMessage, action: "COUNT" }));
});

it("restores a selected person only from the delivered original public thread", async () => {
  const { input, store } = fixture();
  const selectedChoice = { bindingId: principalId, connectionId: principalId, loginDigest: `sha256:${"a".repeat(64)}` };
  store.threadChoice.mockResolvedValue({ state: "SELECTED", choice: selectedChoice } as never);
  input.context[1]!.origin = { sourceKind: "PUBLIC", sourcePostId: rootId } as never;
  input.fetchPublicPage.mockResolvedValue({ order: [rootId], posts: { [rootId]: { id: rootId, user_id: item.authorId,
    channel_id: devMattermostChannelId, type: "", message: `@awp-bot ${rootMessage}`, delete_at: 0, edit_at: 0, root_id: "" } } });
  const result = await answerDevMmDirect(input);
  expect(result).toMatchObject({ state: "ANSWER", text: "3 задачи" });
  expect(answerDevMmThread).toHaveBeenCalledWith(expect.objectContaining({ selectedChoice }));
});

it("uses the verified public question when the planner selects it directly", async () => {
  const { input, planDirect, store } = fixture();
  input.context[0] = { ...input.context[0]!, message: `@awp-bot ${rootMessage}`,
    origin: { sourceKind: "PUBLIC", sourcePostId: rootId } } as never;
  input.fetchPublicPage.mockResolvedValue({ order: [rootId], posts: { [rootId]: { id: rootId, user_id: item.authorId,
    channel_id: devMattermostChannelId, type: "", message: `@awp-bot ${rootMessage}`, delete_at: 0, edit_at: 0, root_id: "" } } });
  planDirect.mockResolvedValue({ action: "STATUS", sourceIndex: 0, taskKey: "QA-1",
    classification: { intent: "ASSIGNED_PERSON", name: "Иванова", operation: "COUNT" } });
  expect(await answerDevMmDirect(input)).toMatchObject({ state: "ANSWER", origin: { sourceKind: "PUBLIC", sourcePostId: rootId } });
  expect(store.hasDeliveredThreadRoot).toHaveBeenCalled();
  expect(answerDevMmThread).toHaveBeenCalledWith(expect.objectContaining({ rootMessage: `@awp-bot ${rootMessage}` }));
});
