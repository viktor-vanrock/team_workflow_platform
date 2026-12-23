import { beforeEach, expect, it, vi } from "vitest";

import { processDevMmClarification } from "../../../packages/runtime-composition/src/mattermost/dev-mm-clarification-loop.ts";
import { readDevMmClarificationReply } from "../../../packages/runtime-composition/src/mattermost/dev-mm-clarification-reply.ts";
import { consumeDevMmClarification } from "../../../packages/runtime-composition/src/mattermost/dev-mm-clarifications.ts";
import { deliverDevMmClarification } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-delivery.ts";
import { answerDevMmPollRequest } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-requests.ts";

vi.mock(
  "../../../packages/runtime-composition/src/mattermost/dev-mm-clarification-reply.ts",
  () => ({ readDevMmClarificationReply: vi.fn() }),
);
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-clarifications.ts", () => ({
  consumeDevMmClarification: vi.fn(),
}));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-delivery.ts", () => ({
  deliverDevMmClarification: vi.fn(),
}));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-requests.ts", () => ({
  answerDevMmPollRequest: vi.fn(),
}));

const target = {
  clarificationId: "clarification",
  principalId: "principal",
  authorId: "author",
  channelId: "channel",
  promptPostId: "prompt",
  candidateBindingIds: ["first", "second"],
  kind: "ASSIGNED_COUNT" as const,
  state: "PENDING" as const,
  bindingId: null,
  replyPostId: null,
};
const close = vi.fn();
const open = vi.fn(async () => ({ page: vi.fn(), close }));
const manager = {};
const input = {
  source: {
    transaction: async (fn: (value: object) => Promise<unknown>) => await fn(manager),
  } as never,
  env: {},
  store: { renew: vi.fn() } as never,
  lease: {} as never,
  authorization: {} as never,
  target,
  open,
  post: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(readDevMmClarificationReply).mockResolvedValue({
    state: "CHOICE",
    postId: "reply",
    candidateIndex: 1,
  });
  vi.mocked(consumeDevMmClarification).mockResolvedValue({
    kind: "ASSIGNED_COUNT",
    login: "ivan",
    connectionId: "jira",
  });
  vi.mocked(answerDevMmPollRequest).mockResolvedValue({ state: "ANSWER", text: "Найдено: 2" });
  vi.mocked(deliverDevMmClarification).mockResolvedValue({
    code: "DELIVERED",
    httpStatus: 201,
    retryAfterMs: 0,
  });
});

it("uses only the numbered saved option and sends the result privately", async () => {
  expect(await processDevMmClarification(input)).toBe(0);
  expect(consumeDevMmClarification).toHaveBeenCalledWith(
    manager,
    input.env,
    expect.objectContaining({
      bindingId: "second",
      replyPostId: "reply",
      authorId: target.authorId,
    }),
  );
  expect(answerDevMmPollRequest).toHaveBeenCalledWith(
    manager,
    input.env,
    target.authorId,
    "",
    { kind: "ASSIGNED_TASKS", target: "JIRA_BINDING", bindingId: "second", count: true },
    target.principalId,
  );
  expect(deliverDevMmClarification).toHaveBeenCalledWith(
    expect.objectContaining({ text: "Найдено: 2" }),
  );
  expect(close).toHaveBeenCalledOnce();
});

it("does not consume or send for missing or invalid replies", async () => {
  vi.mocked(readDevMmClarificationReply).mockResolvedValue({ state: "INVALID" });
  expect(await processDevMmClarification(input)).toBe(0);
  expect(consumeDevMmClarification).not.toHaveBeenCalled();
  expect(deliverDevMmClarification).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});

it("resumes a selected option after restart without reading other messages", async () => {
  const processing = {
    ...target,
    state: "PROCESSING" as const,
    bindingId: "first",
    replyPostId: "reply",
  };
  expect(await processDevMmClarification({ ...input, target: processing })).toBe(0);
  expect(open).not.toHaveBeenCalled();
  expect(consumeDevMmClarification).not.toHaveBeenCalled();
  expect(deliverDevMmClarification).toHaveBeenCalledOnce();
});

it("does not send when access is revoked after selection", async () => {
  vi.mocked(answerDevMmPollRequest).mockResolvedValue({ state: "DENIED" });
  expect(await processDevMmClarification(input)).toBe(0);
  expect(deliverDevMmClarification).not.toHaveBeenCalled();
});

it("passes a verified count to Hermes after the user selects a person", async () => {
  const chat = vi.fn().mockResolvedValue({ answer: "Результат:\nНайдено: 2" });
  expect(await processDevMmClarification({ ...input, chat })).toBe(0);
  expect(chat).toHaveBeenCalledWith(expect.any(String), undefined, {
    lines: ["Найдено: 2"], hasMore: false, scope: "ASSIGNED",
  });
  expect(deliverDevMmClarification).toHaveBeenCalledWith(expect.objectContaining({
    text: "Результат:\nНайдено: 2", verifiedText: "Найдено: 2",
  }));
});
