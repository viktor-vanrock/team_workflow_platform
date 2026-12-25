import { expect, it, vi } from "vitest";

import { devMattermostChannelId } from "../../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import { answerDevMmDirect } from "../../../packages/runtime-composition/src/mattermost/dev-mm-direct-answer.ts";
import { readDevMmDirectContext } from "../../../packages/runtime-composition/src/mattermost/dev-mm-direct-context.ts";
import { deliverDevMmDirect } from "../../../packages/runtime-composition/src/mattermost/dev-mm-direct-delivery.ts";
import { processDevMmDirect } from "../../../packages/runtime-composition/src/mattermost/dev-mm-direct-loop.ts";
import { currentDevMmPollReadAuthority } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts";
import { verifyDevMmThreadReplies } from "../../../packages/runtime-composition/src/mattermost/dev-mm-thread-verified-replies.ts";

vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-direct-answer.ts", () => ({ answerDevMmDirect: vi.fn() }));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-direct-context.ts", () => ({ readDevMmDirectContext: vi.fn() }));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-direct-delivery.ts", () => ({ deliverDevMmDirect: vi.fn() }));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-thread-verified-replies.ts", () => ({ verifyDevMmThreadReplies: vi.fn() }));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts", () => ({ currentDevMmPollReadAuthority: vi.fn() }));

function fixture() {
  const principalId = "11111111-1111-4111-8111-111111111111";
  const item = { authorId: "a".repeat(26), channelId: "b".repeat(26), principalId, postId: "c".repeat(26), anchorPostId: "d".repeat(26) };
  const lease = { owner: principalId, fence: "1", initialized: true, anchorPostId: null };
  const context = [{ postId: item.postId, role: "USER" as const, message: "статус?", rootId: "" }];
  const store = { finishDirect: vi.fn(async () => {}), deferDirect: vi.fn(async () => {}), directClarificationState: vi.fn(async () => "NONE"),
    renew: vi.fn(async () => {}), hasDeliveredThreadRoot: vi.fn(async () => true), readAgentEvidence: vi.fn(async () => []) };
  const reader = { page: vi.fn(), close: vi.fn() };
  vi.mocked(readDevMmDirectContext).mockReset().mockResolvedValue(context);
  vi.mocked(answerDevMmDirect).mockReset().mockResolvedValue({ state: "ANSWER", text: "ответ" });
  vi.mocked(deliverDevMmDirect).mockReset().mockResolvedValue({ code: "DELIVERED", retryAfterMs: 0 });
  vi.mocked(verifyDevMmThreadReplies).mockReset().mockImplementation(async (args) => args.replies);
  return { item, lease, context, store, reader, input: { source: {} as never, env: {}, store: store as never, lease, item,
    authorization: {} as never, open: vi.fn(async () => reader), fetchPublicPage: vi.fn(), classify: vi.fn(), planDirect: vi.fn(),
    readIdentity: vi.fn(), post: vi.fn() } };
}

it("defers an active clarification and does not send a duplicate response", async () => {
  const { input, store, reader, item, lease } = fixture();
  store.directClarificationState.mockResolvedValue("WAIT");
  await processDevMmDirect(input);
  expect(store.deferDirect).toHaveBeenCalledWith(lease, item);
  expect(deliverDevMmDirect).not.toHaveBeenCalled();
  expect(reader.close).toHaveBeenCalledOnce();
});

it("includes a verified prior assistant answer in the direct agent conversation", async () => {
  const { input, context, item } = fixture();
  const previous = { postId: "e".repeat(26), role: "USER" as const, message: "мои задачи?", rootId: "" };
  const bot = { postId: "f".repeat(26), role: "BOT" as const, message: "Задача AWP-1: BLOCKED", rootId: "",
    origin: { sourceKind: "DIRECT" as const, sourcePostId: previous.postId } };
  vi.mocked(readDevMmDirectContext).mockResolvedValue([previous, bot, context[0]!]);
  vi.mocked(currentDevMmPollReadAuthority).mockResolvedValue({ state: "ALLOWED", principalId: item.principalId });
  const model = vi.fn().mockResolvedValue({ answer: "BLOCKED" });
  await processDevMmDirect({ ...input,
    source: { transaction: async (fn: (manager: object) => Promise<unknown>) => await fn({}) } as never,
    env: { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev", AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED: "true", AWP_DEV_HERMES_MM_AGENT_ENABLED: "true" },
    agentModel: model, agentSearch: vi.fn(),
  });
  expect(model.mock.calls[0]![0].messages).toEqual([
    { role: "user", content: previous.message }, { role: "assistant", content: bot.message },
    { role: "user", content: context[0]!.message },
  ]);
  expect(vi.mocked(deliverDevMmDirect).mock.calls[0]![0]).toMatchObject({
    origin: { sourceKind: "DIRECT", sourcePostId: item.postId }, agentEvidence: { answer: "BLOCKED", reads: [] },
  });
});

it("uses the agent in direct messages and rechecks the conversation before delivery", async () => {
  const { input, context, item } = fixture();
  vi.mocked(currentDevMmPollReadAuthority).mockResolvedValue({ state: "ALLOWED", principalId: item.principalId });
  const model = vi.fn().mockResolvedValue({ answer: "2" });
  await processDevMmDirect({ ...input,
    source: { transaction: async (fn: (manager: object) => Promise<unknown>) => await fn({}) } as never,
    env: { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev", AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED: "true", AWP_DEV_HERMES_MM_AGENT_ENABLED: "true" },
    agentModel: model, agentSearch: vi.fn(),
  });
  expect(answerDevMmDirect).not.toHaveBeenCalled();
  expect(model.mock.calls[0]![0].messages).toEqual([{ role: "user", content: "статус?" }]);
  const delivery = vi.mocked(deliverDevMmDirect).mock.calls[0]![0];
  expect(delivery.text).toBe("2");
  expect(await delivery.beforeSend()).toBe(true);
  vi.mocked(readDevMmDirectContext).mockResolvedValue([{ ...context[0]!, message: "изменено" }]);
  expect(await delivery.beforeSend()).toBe(false);
});

it("includes the confirmed public source with its verified private response and rechecks it", async () => {
  const { input, context, item } = fixture();
  const rootId = "e".repeat(26);
  const botId = "f".repeat(26);
  vi.mocked(readDevMmDirectContext).mockResolvedValue([
    { postId: botId, role: "BOT", rootId: "", message: "QA-1", origin: { sourceKind: "PUBLIC", sourcePostId: rootId } },
    context[0]!,
  ]);
  const post = { id: rootId, user_id: item.authorId, channel_id: devMattermostChannelId,
    type: "", message: "@awp-bot задачи Иванова?", delete_at: 0, edit_at: 0, root_id: "" };
  input.fetchPublicPage.mockResolvedValue({ order: [rootId], posts: { [rootId]: post } } as never);
  await processDevMmDirect(input);
  expect(answerDevMmDirect).toHaveBeenCalledWith(expect.objectContaining({ context: [
    expect.objectContaining({ role: "USER", message: post.message, origin: { sourceKind: "PUBLIC", sourcePostId: rootId } }),
    expect.objectContaining({ role: "BOT", message: "QA-1" }),
    context[0],
  ] }));
  const delivery = vi.mocked(deliverDevMmDirect).mock.calls[0]![0];
  expect(await delivery.beforeSend()).toBe(true);
  post.message = "@awp-bot изменённый вопрос";
  expect(await delivery.beforeSend()).toBe(false);
});

it("skips a consumed choice without treating it as a new request", async () => {
  const { input, store, item, lease } = fixture();
  store.directClarificationState.mockResolvedValue("CONSUMED");
  await processDevMmDirect(input);
  expect(store.finishDirect).toHaveBeenCalledWith(lease, item, "SKIPPED");
  expect(deliverDevMmDirect).not.toHaveBeenCalled();
});

it("rechecks context and answer before sending and refuses changed messages", async () => {
  const { input, context, reader } = fixture();
  await processDevMmDirect(input);
  const delivery = vi.mocked(deliverDevMmDirect).mock.calls[0]![0];
  expect(await delivery.beforeSend()).toBe(true);
  vi.mocked(readDevMmDirectContext).mockResolvedValue([{ ...context[0]!, message: "изменено" }]);
  expect(await delivery.beforeSend()).toBe(false);
  expect(reader.close).toHaveBeenCalledOnce();
});

it("reuses the model plan while rechecking the answer", async () => {
  const { input } = fixture();
  input.planDirect.mockResolvedValue({ action: "CLARIFY" });
  vi.mocked(answerDevMmDirect).mockImplementation(async (args) => {
    await args.planDirect([{ role: "USER", message: "статус?" }]);
    return { state: "ANSWER", text: "ответ" };
  });
  await processDevMmDirect(input);
  const delivery = vi.mocked(deliverDevMmDirect).mock.calls[0]![0];
  expect(await delivery.beforeSend()).toBe(true);
  expect(input.planDirect).toHaveBeenCalledOnce();
  expect(answerDevMmDirect).toHaveBeenCalledTimes(2);
});

it("logs direct processing stages without messages", async () => {
  const { input } = fixture();
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    input.planDirect.mockResolvedValue({ action: "KEYS", sourceIndex: 0 });
    vi.mocked(answerDevMmDirect).mockImplementation(async (args) => {
      await args.planDirect([{ role: "USER", message: "личный текст" }]);
      return { state: "ANSWER", text: "QA-1" };
    });
    await processDevMmDirect(input);
    expect(log).toHaveBeenCalledWith("DEV_MM_CONTEXT stage=DIRECT code=PICKED");
    expect(log).toHaveBeenCalledWith("DEV_MM_CONTEXT stage=DIRECT_PLAN code=KEYS");
    expect(log).toHaveBeenCalledWith("DEV_MM_CONTEXT stage=DIRECT_DELIVERY code=DELIVERED");
    expect(log.mock.calls.flat().join(" ")).not.toContain("личный текст");
  } finally { log.mockRestore(); }
});

it("does not retry a failed model plan during the final check", async () => {
  const { input } = fixture();
  input.planDirect.mockRejectedValue(new Error("unavailable"));
  vi.mocked(answerDevMmDirect).mockImplementation(async (args) => {
    await args.planDirect([{ role: "USER", message: "статус?" }]).catch(() => undefined);
    return { state: "ANSWER", text: "не удалось" };
  });
  await processDevMmDirect(input);
  const delivery = vi.mocked(deliverDevMmDirect).mock.calls[0]![0];
  expect(await delivery.beforeSend()).toBe(true);
  expect(input.planDirect).toHaveBeenCalledOnce();
});

it("defers a rate-limited response instead of dropping the user's message", async () => {
  const { input, store, item, lease } = fixture();
  vi.mocked(deliverDevMmDirect).mockResolvedValue({ code: "DENIED", retryAfterMs: 0 });
  await processDevMmDirect(input);
  expect(store.deferDirect).toHaveBeenCalledWith(lease, item);
  expect(store.finishDirect).not.toHaveBeenCalled();
});
