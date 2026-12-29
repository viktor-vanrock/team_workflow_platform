import { createHash } from "node:crypto";

import { expect, it, vi } from "vitest";

import { devMattermostBotUserId, devMattermostChannelId } from "../../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import { createDevMmPollLoop } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-loop.ts";

const mocks = vi.hoisted(() => ({ publicDelivery: vi.fn(), privateDelivery: vi.fn(), finish: vi.fn(),
  authority: vi.fn(), createAuthority: vi.fn(), assignAuthority: vi.fn(), current: vi.fn(), history: vi.fn(), page: vi.fn(), message: vi.fn(), session: vi.fn(),
  turn: vi.fn(), turns: vi.fn(), delivered: vi.fn() }));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-store.ts", () => ({
  DevMmPollStore: class {
    acquire = async () => ({ owner: "owner", fence: "1" });
    renew = async () => {};
    cleanup = async () => {};
    claim = async () => ({ postId: "a".repeat(26), authorId: "b".repeat(26), dmState: "NOT_STARTED" });
    finish = mocks.finish;
    hasDeliveredThreadRoot = mocks.delivered;
    createThreadSession = async () => true;
    readCreateThreadTurn = mocks.turn;
    listCreateThreadTurns = mocks.turns;
    readCreateThreadSession = mocks.session;
  },
}));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-http.ts", () => ({
  DevMmPollHttp: class { verifyBot = async () => {}; page = mocks.page; },
  DevMmPollHttpError: class extends Error {},
}));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-page.ts", () => ({
  readDevMmPollPage: async () => "ACCEPTED", readDevMmPollInput: mocks.message,
  readDevMmPollDeliveryRoot: async () => "c".repeat(26), readDevMmPollVerifiedSource: mocks.current,
  readDevMmPollThreadHistory: mocks.history, readDevMmPollThreadRoot: async () => null,
  isDevMmPollThreadRootAvailable: async () => true,
}));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts", () => ({
  currentDevMmPollReadAuthority: mocks.authority, currentDevMmPollCreateAuthority: mocks.createAuthority,
  currentDevMmPollAssignAuthority: mocks.assignAuthority,
}));

it("routes an assignment preview to the current author and thread", async () => {
  vi.clearAllMocks();
  const postId = "a".repeat(26), authorId = "b".repeat(26), rootId = "c".repeat(26);
  const message = "@awp-bot назначь RNDB2C-42 на Ивашкина";
  mocks.message.mockResolvedValue(message);
  mocks.authority.mockResolvedValue({ state: "ALLOWED", principalId: "principal" });
  mocks.assignAuthority.mockResolvedValue({ state: "ALLOWED", principalId: "principal" });
  const presentation = { text: "Подтвердите изменение", beforeSend: vi.fn(async () => true),
    onDeliveredPost: vi.fn(async () => {}) };
  const assignment = { confirm: vi.fn(), prepare: vi.fn(async () => ({ state: "PREVIEW", presentation })) };
  const context = vi.fn(() => assignment as never);
  mocks.publicDelivery.mockImplementation(async (input: { beforeThreadSend: () => Promise<boolean> }) => {
    expect(await input.beforeThreadSend()).toBe(true);
  });
  const worker = createDevMmPollLoop({ source: { transaction: async (callback: (manager: object) => unknown) => await callback({}) } as never,
    env: { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev", AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED: "true",
      AWP_DEV_HERMES_MM_AGENT_ENABLED: "true" }, authorization: {} as never, get: vi.fn(), post: vi.fn(), agentModel: vi.fn(),
    assignContext: context });
  await worker.run();
  expect(context).toHaveBeenCalledWith(expect.objectContaining({ authorId, principalId: "principal", rootId }));
  expect(assignment.prepare).toHaveBeenCalledWith(expect.objectContaining({ sourcePostId: postId, messages: [{ role: "user", content: message }] }));
  expect(mocks.publicDelivery).toHaveBeenCalledWith(expect.objectContaining({ postId, threadRootId: rootId, text: presentation.text }));
  expect(assignment.confirm).not.toHaveBeenCalled();
});

it.each([false, true])("uses only the author's answered context for an assignee reference (changed=%s)", async (changed) => {
  vi.clearAllMocks();
  const postId = "a".repeat(26), rootId = "c".repeat(26), priorId = "f".repeat(26);
  const message = "@awp-bot назначь RNDB2C-42 на него", previous = "@awp-bot сколько задач у Ивашкина";
  mocks.message.mockResolvedValue(message);
  mocks.authority.mockResolvedValue({ state: "ALLOWED", principalId: "principal" });
  mocks.assignAuthority.mockResolvedValue({ state: "ALLOWED", principalId: "principal" });
  mocks.current.mockResolvedValue(null);
  mocks.history.mockResolvedValue([{ postId: priorId, message: previous }]);
  mocks.delivered.mockImplementation(async (_lease, candidate: string) => candidate === priorId);
  const presentation = { text: "Подтвердите изменение", beforeSend: vi.fn(async () => true), onDeliveredPost: vi.fn() };
  const assignment = { confirm: vi.fn(), prepare: vi.fn(async () => ({ state: "PREVIEW", presentation })) };
  mocks.publicDelivery.mockImplementation(async (input: { beforeThreadSend: () => Promise<boolean> }) => {
    if (changed) mocks.history.mockResolvedValue([]);
    expect(await input.beforeThreadSend()).toBe(!changed);
  });
  const worker = createDevMmPollLoop({ source: { transaction: async (callback: (manager: object) => unknown) => await callback({}) } as never,
    env: { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev", AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED: "true",
      AWP_DEV_HERMES_MM_AGENT_ENABLED: "true" }, authorization: {} as never, get: vi.fn(), post: vi.fn(), agentModel: vi.fn(),
    assignContext: () => assignment as never });
  await worker.run();
  expect(assignment.prepare).toHaveBeenCalledWith(expect.objectContaining({ sourcePostId: postId,
    messages: [{ role: "user", content: previous }, { role: "user", content: message }] }));
  expect(mocks.publicDelivery).toHaveBeenCalledWith(expect.objectContaining({ postId, threadRootId: rootId }));
});

it("does not route an unmatched assignment confirmation to task creation", async () => {
  vi.clearAllMocks();
  mocks.message.mockResolvedValue("@awp-bot подтверждаю изменение исполнителя задачи");
  mocks.authority.mockResolvedValue({ state: "ALLOWED", principalId: "principal" });
  mocks.assignAuthority.mockResolvedValue({ state: "ALLOWED", principalId: "principal" });
  const assignment = { confirm: vi.fn(async () => ({ state: "NO_PREVIEW" })), prepare: vi.fn() };
  const createContext = vi.fn();
  mocks.publicDelivery.mockResolvedValue(undefined);
  const worker = createDevMmPollLoop({ source: { transaction: async (callback: (manager: object) => unknown) => await callback({}) } as never,
    env: { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev", AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED: "true",
      AWP_DEV_HERMES_MM_AGENT_ENABLED: "true" }, authorization: {} as never, get: vi.fn(), post: vi.fn(), agentModel: vi.fn(),
    assignContext: () => assignment as never, createContext });
  await worker.run();
  expect(assignment.confirm).toHaveBeenCalledWith("a".repeat(26));
  expect(createContext).not.toHaveBeenCalled();
  expect(mocks.publicDelivery).toHaveBeenCalledWith(expect.objectContaining({
    text: "Не удалось подтвердить изменение исполнителя. Повторите запрос.",
  }));
});
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-delivery.ts", () => ({
  deliverDevMmPublic: mocks.publicDelivery, deliverDevMmPoll: mocks.privateDelivery,
}));

it("runs creation in the existing group thread and presents only the authorised author's draft", async () => {
  vi.clearAllMocks();
  mocks.turn.mockResolvedValue(null);
  mocks.turns.mockResolvedValue([]);
  mocks.message.mockResolvedValue("@awp-bot создай задачу");
  const authorId = "b".repeat(26), rootId = "c".repeat(26), postId = "a".repeat(26);
  mocks.authority.mockResolvedValue({ state: "ALLOWED", principalId: "principal" });
  mocks.createAuthority.mockResolvedValue({ state: "ALLOWED", principalId: "principal" });
  mocks.current.mockImplementation(async (input: { postId: string }) => input.postId === postId
    ? { postId, rootId, message: "@awp-bot создай задачу" } : null);
  mocks.history.mockResolvedValue([]);
  const userPost = { id: postId, user_id: authorId, channel_id: "ignored", root_id: rootId,
    type: "", message: "@awp-bot создай задачу", edit_at: 0, delete_at: 0 };
  const creation = { runtime: { readSkills: [], proposal: { skill: { name: "prepare_task_creation", description: "",
    parameters: {}, execute: vi.fn() }, proposal: () => ({ task: true }), revalidate: async () => true },
    revalidate: async () => true }, store: { findPresented: vi.fn(async () => null),
    prepare: vi.fn(async () => ({ id: "draft" })), preview: vi.fn(async () => "Подтвердите задачу"),
    presented: vi.fn(async () => true) }, enqueue: vi.fn() };
  const model = vi.fn().mockResolvedValueOnce({ toolCalls: [{ id: "route", name: "select_task_creation_conversation", arguments: {} }] })
    .mockResolvedValueOnce({ answer: "preview" });
  let context: { channelId: string } | undefined;
  mocks.page.mockImplementation(async () => ({ order: [postId], posts: { [postId]: { ...userPost, channel_id: context!.channelId } } }));
  mocks.publicDelivery.mockImplementation(async (input: { beforeThreadSend: () => Promise<boolean>;
    onDeliveredThreadPost: (post: { channelId: string; postId: string; text: string }) => Promise<void>; text: string }) => {
    expect(await input.beforeThreadSend()).toBe(true);
    await input.onDeliveredThreadPost({ channelId: context!.channelId, postId: "d".repeat(26), text: input.text });
    return { code: "DELIVERED", httpStatus: 201, retryAfterMs: 0 };
  });
  const worker = createDevMmPollLoop({ source: { transaction: async (callback: (manager: object) => unknown) => await callback({}) } as never,
    env: { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev", AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED: "true",
      AWP_DEV_HERMES_MM_AGENT_ENABLED: "true" }, authorization: {} as never, get: vi.fn(), post: vi.fn(), agentModel: model,
    createContext: (input) => { context = input; return creation as never; } });
  await worker.run();
  expect(mocks.publicDelivery).toHaveBeenCalledWith(expect.objectContaining({ postId, threadRootId: rootId, text: "Подтвердите задачу" }));
  expect(creation.store.presented).toHaveBeenCalledWith(expect.objectContaining({ draftId: "draft", postId: "d".repeat(26) }));
  expect(mocks.privateDelivery).not.toHaveBeenCalled();
  expect(model.mock.calls[0]![0].messages).toEqual([{ role: "user", content: "@awp-bot создай задачу" }]);
});

it("includes the author's previously answered search when preparing a task in the same thread", async () => {
  vi.clearAllMocks();
  const postId = "a".repeat(26), rootId = "c".repeat(26), priorId = "f".repeat(26);
  const previous = "@awp-bot сколько задач у Ивашкина", message = "@awp-bot создай задачу на него";
  mocks.message.mockResolvedValue(message);
  mocks.authority.mockResolvedValue({ state: "ALLOWED", principalId: "principal" });
  mocks.createAuthority.mockResolvedValue({ state: "ALLOWED", principalId: "principal" });
  mocks.turn.mockResolvedValue(null);
  mocks.turns.mockResolvedValue([]);
  mocks.delivered.mockImplementation(async (_lease, candidate: string) => candidate === priorId);
  mocks.current.mockImplementation(async (input: { postId: string }) => input.postId === postId
    ? { postId, rootId, message } : null);
  mocks.history.mockResolvedValue([{ postId: priorId, message: previous }]);
  const creation = { runtime: { readSkills: [], proposal: { skill: { name: "prepare_task_creation", description: "",
    parameters: {}, execute: vi.fn() }, proposal: () => null, revalidate: async () => true } },
    store: { findPresented: vi.fn(async () => null) }, enqueue: vi.fn() };
  const model = vi.fn().mockResolvedValueOnce({ toolCalls: [{ id: "route", name: "select_task_creation_conversation", arguments: {} }] })
    .mockResolvedValueOnce({ answer: "Укажите название и описание" });
  mocks.publicDelivery.mockImplementation(async (input: { beforeThreadSend: () => Promise<boolean> }) => {
    expect(await input.beforeThreadSend()).toBe(true);
  });
  const worker = createDevMmPollLoop({ source: { transaction: async (callback: (manager: object) => unknown) => await callback({}) } as never,
    env: { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev", AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED: "true",
      AWP_DEV_HERMES_MM_AGENT_ENABLED: "true" }, authorization: {} as never, get: vi.fn(), post: vi.fn(), agentModel: model,
    createContext: () => creation as never });
  await worker.run();
  expect((model.mock.calls[0]![0] as { messages: unknown[] }).messages).toEqual([
    { role: "user", content: previous }, { role: "user", content: message },
  ]);
  expect(creation.enqueue).not.toHaveBeenCalled();
});

it.each([true, false])("requires intact recorded history for an unmentioned continuation (intact=%s)", async (intact) => {
  vi.clearAllMocks();
  const postId = "a".repeat(26), authorId = "b".repeat(26), rootId = "c".repeat(26), priorId = "d".repeat(26), botId = "e".repeat(26);
  const message = "Исполнитель не нужен", previous = "@awp-bot создай задачу", prompt = "Укажите данные задачи";
  const digest = (value: string) => createHash("sha256").update(value).digest("hex");
  mocks.message.mockResolvedValue(null);
  mocks.authority.mockResolvedValue({ state: "ALLOWED", principalId: "principal" });
  mocks.createAuthority.mockResolvedValue({ state: "ALLOWED", principalId: "principal" });
  mocks.session.mockResolvedValue({ principalId: "principal", sourcePostId: priorId, sourceMessageDigest: digest(previous),
    botPostId: botId, botMessageDigest: digest(prompt) });
  mocks.turn.mockResolvedValue({ botPostId: botId, botMessageDigest: digest(prompt) });
  mocks.turns.mockResolvedValue([priorId]);
  mocks.current.mockImplementation(async (input: { postId: string }) => input.postId === postId
    ? { postId, rootId, message } : input.postId === priorId ? { postId: priorId, rootId, message: previous } : null);
  mocks.history.mockResolvedValue(intact ? [{ postId: priorId, message: previous }] : []);
  let channelId = "";
  mocks.page.mockImplementation(async () => {
    const posts = [{ id: postId, user_id: authorId, message }, { id: botId, user_id: devMattermostBotUserId, message: prompt }]
      .map((entry) => ({ ...entry, channel_id: channelId, root_id: rootId, type: "", edit_at: 0, delete_at: 0 }));
    return { order: posts.map((entry) => entry.id), posts: Object.fromEntries(posts.map((entry) => [entry.id, entry])) };
  });
  const creation = { runtime: { readSkills: [], proposal: { skill: { name: "prepare_task_creation", description: "",
    parameters: {}, execute: vi.fn() }, proposal: () => null, revalidate: async () => true } },
    store: { findPresented: vi.fn(async () => null) }, enqueue: vi.fn() };
  const model = vi.fn().mockResolvedValueOnce({ toolCalls: [{ id: "route", name: "select_task_creation_conversation", arguments: {} }] })
    .mockResolvedValueOnce({ answer: "Уточните описание" });
  mocks.publicDelivery.mockImplementation(async (input: { beforeThreadSend: () => Promise<boolean> }) => {
    expect(await input.beforeThreadSend()).toBe(true);
    return { code: "DELIVERED", httpStatus: 201, retryAfterMs: 0 };
  });
  const worker = createDevMmPollLoop({ source: { transaction: async (callback: (manager: object) => unknown) => await callback({}) } as never,
    env: { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev", AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED: "true",
      AWP_DEV_HERMES_MM_AGENT_ENABLED: "true" }, authorization: {} as never, get: vi.fn(), post: vi.fn(), agentModel: model,
    createContext: (input) => { channelId = input.channelId; return creation as never; } });
  channelId = devMattermostChannelId;
  await worker.run();
  if (!intact) {
    expect(mocks.finish).toHaveBeenCalledWith(expect.anything(), postId, "INPUT_UNAVAILABLE");
    expect(mocks.publicDelivery).not.toHaveBeenCalled();
    expect(model).not.toHaveBeenCalled();
    return;
  }
  expect(mocks.publicDelivery).toHaveBeenCalledWith(expect.objectContaining({ postId, threadRootId: rootId }));
  expect((model.mock.calls[0]![0] as { messages: unknown[] }).messages).toEqual([
    { role: "user", content: previous }, { role: "assistant", content: prompt }, { role: "user", content: message },
  ]);
  expect(creation.enqueue).not.toHaveBeenCalled();
});

it("keeps an independent question in the same thread out of another person's creation flow", async () => {
  vi.clearAllMocks();
  mocks.turn.mockResolvedValue(null);
  mocks.turns.mockResolvedValue([]);
  const postId = "a".repeat(26), rootId = "c".repeat(26);
  const message = "@awp-bot расскажи о проекте";
  mocks.message.mockResolvedValue(message);
  mocks.authority.mockResolvedValue({ state: "ALLOWED", principalId: "principal" });
  mocks.createAuthority.mockResolvedValue({ state: "ALLOWED", principalId: "principal" });
  mocks.current.mockImplementation(async (input: { postId: string }) => input.postId === postId
    ? { postId, rootId, message } : null);
  mocks.history.mockResolvedValue([]);
  mocks.page.mockResolvedValue({ order: [], posts: {} });
  mocks.privateDelivery.mockResolvedValue({ code: "DELIVERED", httpStatus: 201, retryAfterMs: 0 });
  const creation = { store: { findPresented: vi.fn(async () => null) }, enqueue: vi.fn() };
  const model = vi.fn().mockResolvedValueOnce({ answer: "not creation" }).mockResolvedValueOnce({ answer: "Ответ на вопрос" });
  const worker = createDevMmPollLoop({ source: { transaction: async (callback: (manager: object) => unknown) => await callback({}) } as never,
    env: { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev", AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED: "true",
      AWP_DEV_HERMES_MM_AGENT_ENABLED: "true" }, authorization: {} as never, get: vi.fn(), post: vi.fn(), agentModel: model,
    agentSearch: vi.fn(), createContext: () => creation as never });
  await worker.run();
  expect(creation.enqueue).not.toHaveBeenCalled();
  expect(mocks.publicDelivery).not.toHaveBeenCalled();
  expect(mocks.privateDelivery).toHaveBeenCalledWith(expect.objectContaining({ postId, threadRootId: rootId, text: "Ответ на вопрос" }));
  expect((model.mock.calls[1]![0] as { messages: unknown[] }).messages).toEqual([{ role: "user", content: message }]);
});

it("answers a general unrelated question in the existing group thread without exposing private reads", async () => {
  vi.clearAllMocks();
  mocks.turn.mockResolvedValue(null);
  mocks.turns.mockResolvedValue([]);
  const postId = "a".repeat(26), rootId = "c".repeat(26), message = "@awp-bot привет";
  mocks.message.mockResolvedValue(message);
  mocks.authority.mockResolvedValue({ state: "ALLOWED", principalId: "principal" });
  mocks.createAuthority.mockResolvedValue({ state: "ALLOWED", principalId: "principal" });
  mocks.current.mockImplementation(async (input: { postId: string }) => input.postId === postId
    ? { postId, rootId, message } : null);
  mocks.history.mockResolvedValue([]);
  mocks.page.mockResolvedValue({ order: [], posts: {} });
  mocks.publicDelivery.mockImplementation(async (input: { beforeThreadSend: () => Promise<boolean> }) => {
    expect(await input.beforeThreadSend()).toBe(true);
    return { code: "DELIVERED", httpStatus: 201, retryAfterMs: 0 };
  });
  const model = vi.fn().mockResolvedValueOnce({ answer: "not creation" }).mockResolvedValueOnce({ answer: "Привет!" });
  const worker = createDevMmPollLoop({ source: { transaction: async (callback: (manager: object) => unknown) => await callback({}) } as never,
    env: { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev", AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED: "true",
      AWP_DEV_HERMES_MM_AGENT_ENABLED: "true", AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" }, authorization: {} as never,
    get: vi.fn(), post: vi.fn(), agentModel: model, agentSearch: vi.fn(),
    createContext: () => ({ store: { findPresented: vi.fn(async () => null) }, enqueue: vi.fn() }) as never });
  await worker.run();
  expect(mocks.publicDelivery).toHaveBeenCalledWith(expect.objectContaining({ postId, threadRootId: rootId, text: "Привет!" }));
  expect(mocks.privateDelivery).not.toHaveBeenCalled();
});
