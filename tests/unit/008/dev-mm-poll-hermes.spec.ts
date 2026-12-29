import { beforeEach, describe, expect, it, vi } from "vitest";

import type { DevMmAgentModel } from "../../../packages/runtime-composition/src/hermes/dev-mm-agent.ts";
import type {
  DevMmListFacts,
  DevMmTaskFacts,
} from "../../../packages/runtime-composition/src/hermes/dev-mm-chat.ts";
import { type DevMmDirectMessage, type DevMmThreadAction, type DevMmThreadPlan, planDevMmThread } from "../../../packages/runtime-composition/src/hermes/dev-mm-tool-plan.ts";
import { answerDevMmNamedAssignee } from "../../../packages/runtime-composition/src/mattermost/dev-mm-assignee-answer.ts";
import { answerDevMmLiveNamedAssignee } from "../../../packages/runtime-composition/src/mattermost/dev-mm-live-assignee-flow.ts";
import { createDevMmPollLoop } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-loop.ts";
import { currentDevMmPollReadAuthority } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts";
import * as threadAnswers from "../../../packages/runtime-composition/src/mattermost/dev-mm-thread-answer.ts";

const fixtures = vi.hoisted(() => ({
  message: "@awp-bot покажи мои обращения",
  finish: vi.fn(),
  deliver: vi.fn(),
  publicDeliver: vi.fn(),
  pause: vi.fn().mockResolvedValue(undefined),
  root: vi.fn(),
  rootDelivered: vi.fn(),
  history: vi.fn(),
  publicDialogue: vi.fn(),
  threadChoice: vi.fn(),
  threadPlan: vi.fn<(rootMessage: string, message: string, history: string[], dialogue?: DevMmDirectMessage[]) => Promise<DevMmThreadAction | DevMmThreadPlan>>(),
  threadReplies: vi.fn(),
  verifyReplies: vi.fn(),
  agentEvidence: vi.fn(),
  directChannel: vi.fn(),
}));

vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-store.ts", () => ({
  DevMmPollStore: class {
    acquire = vi.fn().mockResolvedValue({ owner: "owner", fence: "1" });
    renew = vi.fn().mockResolvedValue(undefined);
    recoverDirectInbox = vi.fn().mockResolvedValue(undefined);
    cleanup = vi.fn().mockResolvedValue(undefined);
    claim = vi
      .fn()
      .mockResolvedValue({ postId: "post", authorId: "author", dmState: "NOT_STARTED" });
    finish = fixtures.finish;
    pause = fixtures.pause;
    hasDeliveredThreadRoot = fixtures.rootDelivered;
    threadChoice = fixtures.threadChoice;
    readAgentEvidence = fixtures.agentEvidence;
    directChannelForAuthor = fixtures.directChannel;
  },
}));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-assignee-answer.ts", () => ({
  answerDevMmNamedAssignee: vi.fn(),
}));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-live-assignee-flow.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../packages/runtime-composition/src/mattermost/dev-mm-live-assignee-flow.ts")>(),
  answerDevMmLiveNamedAssignee: vi.fn(),
}));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-http.ts", () => ({
  DevMmPollHttp: class {
    verifyBot = vi.fn().mockResolvedValue(undefined);
    page = vi.fn();
  },
  DevMmPollHttpError: class extends Error {},
}));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-page.ts", () => ({
  readDevMmPollInput: async () => fixtures.message,
  readDevMmPollDeliveryRoot: async () => (await fixtures.root())?.postId ?? "post",
  readDevMmPollPage: async () => "ACCEPTED",
  readDevMmPollThreadRoot: fixtures.root,
  readDevMmPollThreadHistory: fixtures.history,
  readDevMmPollThreadPublicDialogue: fixtures.publicDialogue,
}));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-thread-context.ts", () => ({
  readDevMmThreadPrivateReplies: fixtures.threadReplies,
}));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-thread-verified-replies.ts", () => ({
  verifyDevMmThreadReplies: fixtures.verifyReplies,
}));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-delivery.ts", () => ({
  deliverDevMmPoll: fixtures.deliver,
  deliverDevMmPublic: fixtures.publicDeliver,
}));
vi.mock(
  "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts",
  () => ({
    currentDevMmPollReadAuthority: vi.fn(),
  }),
);

const enabled = {
  AWP_ENVIRONMENT: "NON_PROD",
  AWP_SUPERADMIN_ENVIRONMENT: "dev",
  AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED: "true",
};
const allowed = { state: "ALLOWED" as const, principalId: "principal" };

describe("worker Hermes intent handling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fixtures.message = "@awp-bot покажи мои обращения";
    fixtures.root.mockResolvedValue(null);
    fixtures.history.mockResolvedValue([]);
    fixtures.publicDialogue.mockResolvedValue([]);
    fixtures.rootDelivered.mockResolvedValue(true);
    fixtures.threadChoice.mockResolvedValue({ state: "NONE" });
    fixtures.threadPlan.mockResolvedValue("LIST");
    fixtures.threadReplies.mockResolvedValue([]);
    fixtures.verifyReplies.mockImplementation(async (input: { replies: unknown[] }) => input.replies);
    fixtures.agentEvidence.mockResolvedValue([]);
    fixtures.directChannel.mockResolvedValue({ channelId: "channel" });
    fixtures.deliver.mockResolvedValue({ code: "DELIVERED", httpStatus: 201, retryAfterMs: 0 });
    fixtures.publicDeliver.mockResolvedValue({
      code: "DELIVERED",
      httpStatus: 201,
      retryAfterMs: 0,
    });
    vi.mocked(currentDevMmPollReadAuthority).mockResolvedValue(allowed);
  });

  function setup(
    classify: (message: string) => Promise<unknown>,
    env: Readonly<Record<string, string | undefined>> = enabled,
    chat?: (message: string, task?: DevMmTaskFacts, list?: DevMmListFacts) => Promise<unknown>,
    clock?: () => number,
    readAssignee?: () => Promise<string | null>,
    readTask?: () => Promise<DevMmTaskFacts>,
    readAssigneeIdentity?: () => Promise<{ login: string; displayName: string | null } | null>,
    toolPlan = false,
    withDirect = false,
    agent?: { model: DevMmAgentModel; search: () => Promise<unknown> },
  ) {
    let transactionActive = false;
    const manager = { query: vi.fn().mockResolvedValue([]) };
    const source = {
      transaction: async (callback: (entityManager: typeof manager) => Promise<unknown>) => {
        transactionActive = true;
        try {
          return await callback(manager);
        } finally {
          transactionActive = false;
        }
      },
    };
    const worker = createDevMmPollLoop({
      source: source as never,
      env,
      authorization: {} as never,
      ...(agent ? { agentModel: agent.model, agentSearch: agent.search } : {}),
      toolPlan,
      planThread: async (rootMessage, message, history, dialogue) => {
        expect(transactionActive).toBe(false);
        return await fixtures.threadPlan(rootMessage, message, history, dialogue);
      },
      ...(withDirect ? { openDirect: vi.fn() as never } : {}),
      get: vi.fn(),
      post: vi.fn(),
      ...(clock ? { clock } : {}),
      ...(readAssignee ? { readAssignee } : {}),
      ...(readTask ? { readTask } : {}),
      ...(readAssigneeIdentity ? { readAssigneeIdentity } : {}),
      classify: async (message) => {
        expect(transactionActive).toBe(false);
        return await classify(message);
      },
      ...(chat
        ? {
            chat: async (message: string, task?: DevMmTaskFacts, list?: DevMmListFacts) => {
              expect(transactionActive).toBe(false);
              return list ? await chat(message, task, list) : await chat(message, task);
            },
          }
        : {}),
    });
    return { worker, manager };
  }

  it("sends a public thread question and its confirmed history to the agent privately", async () => {
    fixtures.message = "@awp-bot какие статусы его задач";
    fixtures.root.mockResolvedValue({ postId: "root", message: "@awp-bot какие задачи у Ивашки" });
    fixtures.history.mockResolvedValue([{ postId: "previous", message: "@awp-bot сколько задач" }]);
    const model = vi.fn<DevMmAgentModel>().mockResolvedValue({ answer: "BLOCKED" });
    const classify = vi.fn();
    const { worker } = setup(classify, { ...enabled, AWP_DEV_HERMES_MM_AGENT_ENABLED: "true" },
      undefined, undefined, undefined, undefined, undefined, false, false, { model, search: vi.fn() });
    await worker.run();
    expect(classify).not.toHaveBeenCalled();
    expect(model.mock.calls[0]![0].messages).toEqual([
      { role: "user", content: "@awp-bot какие задачи у Ивашки" },
      { role: "user", content: "@awp-bot сколько задач" },
      { role: "user", content: fixtures.message },
    ]);
    expect(fixtures.publicDeliver).not.toHaveBeenCalled();
    const delivery = fixtures.deliver.mock.calls[0]![0] as { text: string; beforePrivateSend: () => Promise<boolean> };
    expect(delivery.text).toBe("BLOCKED");
    expect(await delivery.beforePrivateSend()).toBe(true);
    fixtures.root.mockResolvedValue({ postId: "root", message: "изменённое сообщение" });
    expect(await delivery.beforePrivateSend()).toBe(false);
  });

  it("passes a verified private answer into the public thread continuation", async () => {
    fixtures.message = "@awp-bot какие статусы его задач";
    fixtures.root.mockResolvedValue({ postId: "root", message: "@awp-bot какие задачи у Ивашки" });
    fixtures.threadReplies.mockResolvedValue([{ postId: "bot", sourcePostId: "root", message: "RNDB2C-1 — BLOCKED" }]);
    const model = vi.fn<DevMmAgentModel>().mockResolvedValue({ answer: "BLOCKED" });
    const { worker } = setup(vi.fn(), { ...enabled, AWP_DEV_HERMES_MM_AGENT_ENABLED: "true" },
      undefined, undefined, undefined, undefined, undefined, false, true, { model, search: vi.fn() });
    await worker.run();
    expect(model.mock.calls[0]![0].messages).toEqual([
      { role: "user", content: "@awp-bot какие задачи у Ивашки" },
      { role: "assistant", content: "RNDB2C-1 — BLOCKED" },
      { role: "user", content: fixtures.message },
    ]);
    expect(fixtures.agentEvidence).toHaveBeenCalledWith(expect.anything(), expect.anything(), "bot", "RNDB2C-1 — BLOCKED");
  });

  it("does not fall back to local plans when the agent fails", async () => {
    const model = vi.fn<DevMmAgentModel>().mockRejectedValue(new Error("unavailable"));
    const classify = vi.fn();
    const { worker } = setup(classify, { ...enabled, AWP_DEV_HERMES_MM_AGENT_ENABLED: "true" },
      undefined, undefined, undefined, undefined, undefined, false, false, { model, search: vi.fn() });
    await worker.run();
    expect(classify).not.toHaveBeenCalled();
    expect(fixtures.deliver.mock.calls[0]![0].text).toContain("Не удалось обработать запрос через Hermes");
  });

  it("passes labelled Jira facts to the agent and rechecks them before private delivery", async () => {
    const model = vi.fn<DevMmAgentModel>()
      .mockResolvedValueOnce({ toolCalls: [{ id: "jira1", name: "search_awp_jira_tasks", arguments: {} }] })
      .mockResolvedValueOnce({ answer: "BLOCKED" });
    const search = vi.fn().mockResolvedValue({ startAt: 0, total: 1, issues: [{
      key: "AWP-1", fields: { labels: ["awp"], summary: "Task", status: { name: "BLOCKED" }, assignee: null },
    }] });
    const { worker } = setup(vi.fn(), { ...enabled, AWP_DEV_HERMES_MM_AGENT_ENABLED: "true" },
      undefined, undefined, undefined, undefined, undefined, false, false, { model, search });
    await worker.run();
    expect(model.mock.calls[1]![0].messages.at(-1)).toEqual(expect.objectContaining({ role: "tool", content: expect.stringContaining("BLOCKED") }));
    const delivery = fixtures.deliver.mock.calls[0]![0] as { beforePrivateSend: () => Promise<boolean> };
    expect(await delivery.beforePrivateSend()).toBe(true);
    expect(search).toHaveBeenCalledTimes(3);
    search.mockResolvedValue({ startAt: 0, total: 0, issues: [] });
    expect(await delivery.beforePrivateSend()).toBe(false);
    expect(fixtures.publicDeliver).not.toHaveBeenCalled();
  });

  it("uses the tool plan to answer a greeting publicly", async () => {
    fixtures.message = "@awp-bot привет";
    const chat = vi.fn().mockResolvedValue({ answer: "Привет!" });
    const { worker } = setup(
      vi.fn().mockResolvedValue("GENERAL"),
      { ...enabled, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" },
      chat,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
    );
    await worker.run();
    expect(chat).toHaveBeenCalledWith(fixtures.message, undefined);
    expect(fixtures.publicDeliver).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Привет" }),
    );
    expect(fixtures.deliver).not.toHaveBeenCalled();
  });

  it("does not invent a greeting when Hermes returns no plan", async () => {
    fixtures.message = "@awp-bot привет";
    const chat = vi.fn();
    const { worker } = setup(vi.fn().mockResolvedValue("UNKNOWN"),
      { ...enabled, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" }, chat, undefined, undefined, undefined, undefined, true);
    await worker.run();
    expect(fixtures.publicDeliver).not.toHaveBeenCalled();
    expect(fixtures.deliver).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining("Не удалось понять запрос") }));
    expect(chat).not.toHaveBeenCalled();
  });

  it("does not run a named task lookup without a Hermes plan", async () => {
    fixtures.message = "@awp-bot Какие задачи у Ивашкина";
    vi.mocked(answerDevMmLiveNamedAssignee).mockResolvedValue({ state: "ANSWER", text: "QA-1: NEW" });
    const { worker } = setup(vi.fn().mockRejectedValue(new Error("unavailable")), enabled,
      undefined, undefined, undefined, undefined, vi.fn(), true);
    await worker.run();
    expect(answerDevMmLiveNamedAssignee).not.toHaveBeenCalled();
    expect(fixtures.deliver).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining("Не удалось понять запрос") }));
    expect(fixtures.publicDeliver).not.toHaveBeenCalled();
  });

  it("uses the self-assigned tool without trusting a model-provided identity", async () => {
    fixtures.message = "@awp-bot есть ли на мне задачи?";
    const { worker, manager } = setup(
      vi.fn().mockResolvedValue({ intent: "ASSIGNED_SELF", operation: "COUNT" }),
      enabled,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
    );
    manager.query
      .mockResolvedValueOnce([{ connection_header_id: "jira", external_principal_id: "me" }])
      .mockResolvedValueOnce([]);
    await worker.run();
    expect(manager.query.mock.calls[0]![1]).toContain("principal");
    expect(fixtures.deliver.mock.calls[0]![0].text).toContain("найдено задач: 0");
    expect(fixtures.publicDeliver).not.toHaveBeenCalled();
  });

  it("does not replace an unknown tool plan with a local template or execute a fallback query", async () => {
    fixtures.message = "@awp-bot мои запросы";
    const { worker, manager } = setup(
      vi.fn().mockResolvedValue("UNKNOWN"),
      enabled,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
    );
    await worker.run();
    expect(manager.query).not.toHaveBeenCalled();
    expect(fixtures.deliver.mock.calls[0]![0].text).toContain("Не удалось понять запрос");
  });

  it("does not interpret a known command when the dev classifier is disabled", async () => {
    fixtures.message = "@awp-bot мои запросы";
    const classify = vi.fn();
    const { worker, manager } = setup(classify, { ...enabled, AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED: "false" });
    await worker.run();
    expect(classify).not.toHaveBeenCalled();
    expect(manager.query).not.toHaveBeenCalled();
    expect(fixtures.deliver.mock.calls[0]![0].text).toContain("Не удалось понять запрос");
  });

  it("does not interpret a known command when Hermes fails without tool-plan mode", async () => {
    fixtures.message = "@awp-bot мои запросы";
    const classify = vi.fn().mockRejectedValue(new Error("offline"));
    const { worker, manager } = setup(classify);
    await worker.run();
    expect(classify).toHaveBeenCalledWith(fixtures.message);
    expect(manager.query).not.toHaveBeenCalled();
    expect(fixtures.deliver.mock.calls[0]![0].text).toContain("Не удалось понять запрос");
  });

  it("sends a named-assignee result privately after Hermes classifies the question", async () => {
    fixtures.message = "@awp-bot сколько задач у Иван Петров?";
    const classification = { intent: "ASSIGNED_PERSON", name: "Иван Петров", operation: "COUNT" };
    vi.mocked(answerDevMmNamedAssignee).mockResolvedValue({ state: "ANSWER", text: "Найдено: 3" });
    const { worker } = setup(
      vi.fn().mockResolvedValue(classification),
      enabled,
      undefined,
      undefined,
      undefined,
      undefined,
      vi.fn(),
    );
    await worker.run();
    expect(answerDevMmNamedAssignee).toHaveBeenCalledWith(
      expect.objectContaining({ classification, message: fixtures.message }),
    );
    expect(fixtures.deliver).toHaveBeenCalledWith(expect.objectContaining({ text: "Найдено: 3" }));
    expect(fixtures.publicDeliver).not.toHaveBeenCalled();
  });

  it("uses live assignee facts and rechecks before private delivery", async () => {
    fixtures.message = "@awp-bot сколько задач у Иван Петров?";
    const classification = { intent: "ASSIGNED_PERSON", name: "Иван Петров", operation: "COUNT" };
    const fact = "По подтверждённой привязке Jira ivan: По данным AWP найдено задач: 3.";
    vi.mocked(answerDevMmLiveNamedAssignee).mockResolvedValue({ state: "ANSWER", text: fact });
    const chat = vi.fn().mockResolvedValue({ answer: `Нашёл:\n${fact}` });
    const { worker } = setup(
      vi.fn().mockResolvedValue(classification),
      { ...enabled, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" },
      chat,
      undefined,
      undefined,
      undefined,
      vi.fn(),
      true,
    );
    await worker.run();
    expect(chat).not.toHaveBeenCalled();
    expect(fixtures.deliver).toHaveBeenCalledWith(
      expect.objectContaining({ text: fact, beforePrivateSend: expect.any(Function) }),
    );
    const delivery = fixtures.deliver.mock.calls[0]![0] as { beforePrivateSend: () => Promise<boolean> };
    expect(await delivery.beforePrivateSend()).toBe(true);
    expect(answerDevMmLiveNamedAssignee).toHaveBeenCalledTimes(2);
    expect(fixtures.publicDeliver).not.toHaveBeenCalled();
  });

  it("uses the named existence tool selected by Hermes", async () => {
    fixtures.message = "@awp-bot есть задачи на Ивашкин";
    vi.mocked(answerDevMmLiveNamedAssignee).mockResolvedValue({ state: "ANSWER", text: "Иван Ивашкин: задач среди связанных с AWP — 1." });
    const { worker } = setup(vi.fn().mockResolvedValue({ intent: "ASSIGNED_PERSON", name: "Ивашкин", operation: "COUNT" }), enabled, undefined, undefined, undefined, undefined, vi.fn(), true);
    await worker.run();
    expect(answerDevMmLiveNamedAssignee).toHaveBeenCalledWith(expect.objectContaining({
      classification: { intent: "ASSIGNED_PERSON", name: "Ивашкин", operation: "COUNT" },
    }));
    expect(fixtures.deliver).toHaveBeenCalledWith(expect.objectContaining({ text: "Иван Ивашкин: задач среди связанных с AWP — 1." }));
    expect(fixtures.publicDeliver).not.toHaveBeenCalled();
  });

  it("passes statuses-only output selected by Hermes to the authorized worker", async () => {
    fixtures.message = "@awp-bot какие задачи у Ива выведи только статусы";
    const classification = { intent: "ASSIGNED_PERSON", name: "Ива", operation: "STATUSES" };
    const classify = vi.fn().mockResolvedValue(classification);
    vi.mocked(answerDevMmLiveNamedAssignee).mockResolvedValue({ state: "ANSWER", text: "BLOCKED" });
    const { worker } = setup(classify, enabled, undefined, undefined, undefined, undefined, vi.fn(), true);
    await worker.run();
    expect(classify).toHaveBeenCalledWith(fixtures.message);
    expect(answerDevMmLiveNamedAssignee).toHaveBeenCalledWith(expect.objectContaining({ classification }));
    expect(fixtures.deliver).toHaveBeenCalledWith(expect.objectContaining({ text: "BLOCKED", beforePrivateSend: expect.any(Function) }));
  });

  it("answers a task-number follow-up from a delivered same-author root and rechecks it", async () => {
    fixtures.message = "@awp-bot а какой номер задачи";
    fixtures.root.mockResolvedValue({ postId: "root", message: "@awp-bot есть задачи на Ивашкин" });
    fixtures.threadPlan.mockResolvedValue({ action: "LIST", classification: { intent: "ASSIGNED_PERSON", name: "Ивашкин", operation: "COUNT" } });
    vi.mocked(answerDevMmLiveNamedAssignee).mockResolvedValue({ state: "ANSWER", text: "Ивашкин — связанные с AWP задачи:\nQA-1 — задача: NEW" });
    const classify = vi.fn();
    const { worker } = setup(classify, enabled, undefined, undefined, undefined, undefined, vi.fn(), true);
    await worker.run();
    expect(answerDevMmLiveNamedAssignee).toHaveBeenCalledWith(expect.objectContaining({
      message: "@awp-bot есть задачи на Ивашкин",
      classification: { intent: "ASSIGNED_PERSON", name: "Ивашкин", operation: "COUNT" }, threadOperation: "LIST",
    }));
    const delivery = fixtures.deliver.mock.calls[0]![0] as { text: string; beforePrivateSend: () => Promise<boolean> };
    expect(delivery.text).toContain("QA-1");
    expect(await delivery.beforePrivateSend()).toBe(true);
    expect(fixtures.threadPlan).toHaveBeenCalledOnce();
    expect(classify).not.toHaveBeenCalled();
    fixtures.rootDelivered.mockResolvedValue(false);
    expect(await delivery.beforePrivateSend()).toBe(false);
    fixtures.rootDelivered.mockResolvedValue(true);
    fixtures.root.mockResolvedValue(null);
    expect(await delivery.beforePrivateSend()).toBe(false);
    expect(fixtures.publicDeliver).not.toHaveBeenCalled();
  });

  it("uses one plan for a request for only task numbers", async () => {
    fixtures.message = "@awp-bot напиши только номера его задач";
    fixtures.root.mockResolvedValue({ postId: "root", message: "@awp-bot какие задачи у Ивашкина?" });
    fixtures.threadPlan.mockResolvedValue({ action: "KEYS", classification: { intent: "ASSIGNED_PERSON", name: "Ивашкина", operation: "LIST" } });
    const answer = vi.spyOn(threadAnswers, "answerDevMmThread").mockResolvedValue({ state: "ANSWER", text: "QA-1\nQA-2" });
    try {
      const classify = vi.fn();
      const { worker } = setup(classify, enabled, undefined, undefined, undefined, undefined, vi.fn(), true);
      await worker.run();
      expect(fixtures.deliver).toHaveBeenCalledWith(expect.objectContaining({ text: "QA-1\nQA-2" }));
      expect(answer).toHaveBeenCalledWith(expect.objectContaining({ action: "KEYS" }));
      const delivery = fixtures.deliver.mock.calls[0]![0] as { beforePrivateSend: () => Promise<boolean> };
      expect(await delivery.beforePrivateSend()).toBe(true);
      expect(fixtures.threadPlan).toHaveBeenCalledOnce();
      expect(classify).not.toHaveBeenCalled();
    } finally { answer.mockRestore(); }
  });

  it("answers a general thread with one model call and public conversation history", async () => {
    fixtures.message = "@awp-bot 3+3";
    fixtures.root.mockResolvedValue({ postId: "root", message: "@awp-bot 1+1" });
    fixtures.history.mockResolvedValue([{ postId: "prior", message: "@awp-bot 2+2" }]);
    fixtures.publicDialogue.mockResolvedValue([
      { postId: "bot1", role: "BOT", message: "2" },
      { postId: "prior", role: "USER", message: "@awp-bot 2+2" },
      { postId: "bot2", role: "BOT", message: "4" },
    ]);
    const model = vi.fn().mockResolvedValue({ action: "CHAT", answer: "6" });
    fixtures.threadPlan.mockImplementation(async (rootMessage, message, history, dialogue) =>
      await planDevMmThread({ rootMessage, message, history, ...(dialogue ? { dialogue } : {}) }, model));
    const classify = vi.fn();
    const chat = vi.fn();
    const { worker } = setup(classify, { ...enabled, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" }, chat, undefined, undefined, undefined, vi.fn(), true);
    await worker.run();
    expect(fixtures.threadPlan).toHaveBeenCalledOnce();
    expect(model).toHaveBeenCalledOnce();
    expect(fixtures.threadPlan).toHaveBeenCalledWith("@awp-bot 1+1", "@awp-bot 3+3", ["@awp-bot 2+2"], [
      { role: "USER", message: "@awp-bot 1+1" }, { role: "BOT", message: "2" },
      { role: "USER", message: "@awp-bot 2+2" }, { role: "BOT", message: "4" },
    ]);
    expect(fixtures.publicDeliver).toHaveBeenCalledWith(expect.objectContaining({ text: "6" }));
    const publicDelivery = fixtures.publicDeliver.mock.calls[0]![0] as { beforeThreadSend: () => Promise<boolean> };
    expect(await publicDelivery.beforeThreadSend()).toBe(true);
    fixtures.publicDialogue.mockResolvedValue([]);
    expect(await publicDelivery.beforeThreadSend()).toBe(false);
    expect(fixtures.deliver).not.toHaveBeenCalled();
    expect(classify).not.toHaveBeenCalled();
    expect(chat).not.toHaveBeenCalled();
  });

  it("does not publish a chat answer that used a private thread response", async () => {
    fixtures.message = "@awp-bot повтори ответ";
    fixtures.root.mockResolvedValue({ postId: "root", message: "@awp-bot задачи Иванова" });
    fixtures.threadReplies.mockResolvedValue([{ postId: "private", sourcePostId: "root", message: "QA-1" }]);
    fixtures.threadPlan.mockResolvedValue({ action: "CHAT", answer: "QA-1" });
    const { worker } = setup(vi.fn(), { ...enabled, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" }, vi.fn(), undefined, undefined, undefined, vi.fn(), true, true);
    await worker.run();
    expect(fixtures.deliver).toHaveBeenCalledWith(expect.objectContaining({ text: "QA-1", beforePrivateSend: expect.any(Function) }));
    expect(fixtures.publicDeliver).not.toHaveBeenCalled();
  });

  it("does not trust a person invented by the thread planner", async () => {
    fixtures.message = "@awp-bot какой статус?";
    fixtures.root.mockResolvedValue({ postId: "root", message: "@awp-bot какие задачи у Ивашкина?" });
    fixtures.threadPlan.mockResolvedValue({ action: "LIST", classification: { intent: "ASSIGNED_PERSON", name: "Петрова", operation: "LIST" } });
    const { worker } = setup(vi.fn(), enabled, undefined, undefined, undefined, undefined, vi.fn(), true);
    await worker.run();
    expect(answerDevMmLiveNamedAssignee).not.toHaveBeenCalled();
    expect(fixtures.deliver).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining("Уточните") }));
  });

  it("uses a delivered earlier person lookup when the person is absent from the thread root", async () => {
    const personLookup = "@awp-bot найди Ивашкина в Jira";
    const classification = { intent: "ASSIGNED_PERSON", name: "Ивашкина", operation: "COUNT" } as const;
    fixtures.message = "@awp-bot сколько задач на нём?";
    fixtures.root.mockResolvedValue({ postId: "root", message: "@awp-bot привет" });
    fixtures.history.mockResolvedValue([
      { postId: "lookup", message: personLookup },
      { postId: "aside", message: "@awp-bot спасибо" },
    ]);
    fixtures.threadPlan.mockResolvedValue({ action: "COUNT", classification });
    const answer = vi.spyOn(threadAnswers, "answerDevMmThread").mockResolvedValue({ state: "ANSWER", text: "Задач: 1" });
    try {
      const classify = vi.fn();
      const { worker } = setup(classify, enabled, undefined, undefined, undefined, undefined, vi.fn(), true);
      await worker.run();
      expect(fixtures.threadPlan).toHaveBeenCalledOnce();
      expect(classify).not.toHaveBeenCalled();
      expect(answer).toHaveBeenCalledWith(expect.objectContaining({ action: "COUNT", rootMessage: personLookup, classification }));
      expect(fixtures.deliver).toHaveBeenCalledWith(expect.objectContaining({ text: "Задач: 1" }));
      const delivery = fixtures.deliver.mock.calls[0]![0] as { beforePrivateSend: () => Promise<boolean> };
      expect(await delivery.beforePrivateSend()).toBe(true);
      fixtures.history.mockResolvedValue([{ postId: "aside", message: "@awp-bot спасибо" }]);
      expect(await delivery.beforePrivateSend()).toBe(false);
    } finally { answer.mockRestore(); }
  });

  it("logs whether the thread root and follow-up were recognized without logging their text", async () => {
    fixtures.message = "@awp-bot какой номер задачи?";
    fixtures.root.mockResolvedValue({ postId: "root", message: "@awp-bot какие задачи у Ивашкина" });
    fixtures.threadPlan.mockResolvedValue("CLARIFY");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const { worker } = setup(vi.fn().mockResolvedValue("UNKNOWN"), enabled, undefined, undefined, undefined, undefined, vi.fn(), true);
      await worker.run();
      expect(log).toHaveBeenCalledWith("DEV_MM_HERMES stage=THREAD_ROOT code=UNKNOWN");
      expect(log).toHaveBeenCalledWith("DEV_MM_HERMES stage=THREAD_PLAN code=CLARIFY");
      expect(log).toHaveBeenCalledWith("DEV_MM_THREAD_ACTION action=CLARIFY");
      expect(log.mock.calls.flat().join(" ")).not.toContain("Ивашкина");
    } finally {
      log.mockRestore();
    }
  });

  it("reports a thread model outage instead of asking to identify the person again", async () => {
    fixtures.message = "@awp-bot какой номер задачи?";
    fixtures.root.mockResolvedValue({ postId: "root", message: "@awp-bot какие задачи у Ивашкина" });
    fixtures.threadPlan.mockResolvedValue("UNAVAILABLE");
    const { worker } = setup(vi.fn().mockResolvedValue("UNKNOWN"), enabled, undefined, undefined, undefined, undefined, vi.fn(), true);
    await worker.run();
    expect(fixtures.deliver).toHaveBeenCalledWith(expect.objectContaining({
      text: "Не удалось обработать продолжение диалога. Попробуйте ещё раз позже.",
    }));
    expect(fixtures.publicDeliver).not.toHaveBeenCalled();
  });

  it("asks for a person again if the root was not successfully delivered", async () => {
    fixtures.message = "@awp-bot а какой номер задачи";
    fixtures.root.mockResolvedValue({ postId: "root", message: "@awp-bot есть задачи на Ивашкин" });
    fixtures.rootDelivered.mockResolvedValue(false);
    const { worker } = setup(vi.fn().mockResolvedValue("UNKNOWN"), enabled, undefined, undefined, undefined, undefined, vi.fn(), true);
    await worker.run();
    expect(answerDevMmLiveNamedAssignee).not.toHaveBeenCalled();
    expect(fixtures.threadPlan).not.toHaveBeenCalled();
    expect(fixtures.deliver).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining("Не удалось понять запрос") }));
  });

  it("logs a missing confirmed thread root without message content", async () => {
    fixtures.message = "@awp-bot какой номер задачи?";
    fixtures.root.mockResolvedValue({ postId: "root", message: "@awp-bot личный текст" });
    fixtures.rootDelivered.mockResolvedValue(false);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const { worker } = setup(vi.fn().mockResolvedValue("UNKNOWN"), enabled, undefined, undefined, undefined, undefined, vi.fn(), true);
      await worker.run();
      expect(log).toHaveBeenCalledWith("DEV_MM_CONTEXT stage=PUBLIC_ROOT code=NOT_DELIVERED");
      expect(log.mock.calls.flat().join(" ")).not.toContain("личный текст");
    } finally { log.mockRestore(); }
  });

  it("handles an independent named question using the same plan", async () => {
    fixtures.message = "@awp-bot какие задачи у Петрова";
    fixtures.root.mockResolvedValue({ postId: "root", message: "@awp-bot есть задачи на Ивашкин" });
    fixtures.threadPlan.mockResolvedValue({ action: "INDEPENDENT", classification: { intent: "ASSIGNED_PERSON", name: "Петрова", operation: "LIST" } });
    vi.mocked(answerDevMmLiveNamedAssignee).mockResolvedValue({ state: "ANSWER", text: "Петров: QA-2" });
    const classify = vi.fn();
    const { worker } = setup(classify, enabled, undefined, undefined, undefined, undefined, vi.fn(), true);
    await worker.run();
    expect(fixtures.deliver).toHaveBeenCalledWith(expect.objectContaining({ text: "Петров: QA-2" }));
    expect(fixtures.threadPlan).toHaveBeenCalledOnce();
    expect(classify).not.toHaveBeenCalled();
  });

  it("passes only delivered earlier questions in the same thread to the planner", async () => {
    fixtures.message = "@awp-bot а какой статус?";
    fixtures.root.mockResolvedValue({ postId: "root", message: "@awp-bot есть задачи на Ивашкин" });
    fixtures.history.mockResolvedValue([{ postId: "valid", message: "@awp-bot описание QA-1" }, { postId: "undelivered", message: "@awp-bot QA-2" }]);
    fixtures.rootDelivered.mockImplementation(async (_lease: unknown, postId: string) => postId !== "undelivered");
    fixtures.threadPlan.mockResolvedValue("CLARIFY");
    const classify = vi.fn().mockImplementation(async (message: string) => message.includes("Ивашкин") ? { intent: "ASSIGNED_PERSON", name: "Ивашкин", operation: "COUNT" } : "UNKNOWN");
    const { worker } = setup(classify, enabled, undefined, undefined, undefined, undefined, vi.fn(), true);
    await worker.run();
    expect(fixtures.threadPlan).toHaveBeenCalledWith("@awp-bot есть задачи на Ивашкин", fixtures.message, ["@awp-bot описание QA-1"], [
      { role: "USER", message: "@awp-bot есть задачи на Ивашкин" },
      { role: "USER", message: "@awp-bot описание QA-1" },
    ]);
    expect(fixtures.publicDeliver).not.toHaveBeenCalled();
  });

  it("passes confirmed private replies to the thread planner and checks them again before sending", async () => {
    fixtures.message = "@awp-bot какой статус?";
    fixtures.root.mockResolvedValue({ postId: "root", message: "@awp-bot какие задачи у Ивашкина?" });
    fixtures.threadReplies.mockResolvedValue([{ postId: "reply", sourcePostId: "root", message: "Ивашкин: QA-1" }]);
    fixtures.publicDialogue.mockResolvedValue([{ postId: "notice", role: "BOT", message: "ответил в личных сообщениях" }]);
    const classification = { intent: "ASSIGNED_PERSON", name: "Ивашкина", operation: "LIST" };
    const model = vi.fn().mockResolvedValue({ action: "STATUS", taskKey: "QA-1", classification });
    fixtures.threadPlan.mockImplementation(async (rootMessage, message, history, dialogue) =>
      await planDevMmThread({ rootMessage, message, history, ...(dialogue ? { dialogue } : {}) }, model));
    const answer = vi.spyOn(threadAnswers, "answerDevMmThread").mockImplementation(async (input) => ({
      state: "ANSWER", text: input.action === "LIST" ? "Ивашкин: QA-1" : "QA-1: BLOCKED",
    }));
    try {
      const classify = vi.fn().mockResolvedValue({ intent: "ASSIGNED_PERSON", name: "Ивашкина", operation: "LIST" });
      const { worker } = setup(classify, enabled, undefined, undefined, undefined, undefined, vi.fn(), true, true);
      await worker.run();
      expect(fixtures.threadPlan).toHaveBeenCalledWith("@awp-bot какие задачи у Ивашкина?", fixtures.message, [], [
        { role: "USER", message: "@awp-bot какие задачи у Ивашкина?" }, { role: "BOT", message: "Ивашкин: QA-1" },
      ]);
      expect(model).toHaveBeenCalledOnce();
      expect(classify).not.toHaveBeenCalled();
      expect(answer).toHaveBeenCalledWith(expect.objectContaining({ action: "STATUS", contextTaskKey: "QA-1", classification }));
      expect(fixtures.deliver).toHaveBeenCalledWith(expect.objectContaining({ text: "QA-1: BLOCKED" }));
      expect(fixtures.publicDeliver).not.toHaveBeenCalled();
      const delivery = fixtures.deliver.mock.calls[0]![0] as { beforePrivateSend: () => Promise<boolean> };
      expect(await delivery.beforePrivateSend()).toBe(true);
      fixtures.threadReplies.mockResolvedValue([]);
      expect(await delivery.beforePrivateSend()).toBe(false);
    } finally {
      answer.mockRestore();
    }
  });

  it("does not send an outdated private answer to the model", async () => {
    fixtures.message = "@awp-bot какой статус?";
    fixtures.root.mockResolvedValue({ postId: "root", message: "@awp-bot какие задачи у Ивашкина?" });
    fixtures.threadReplies.mockResolvedValue([{ postId: "reply", sourcePostId: "root", message: "Старые данные QA-1" }]);
    fixtures.verifyReplies.mockResolvedValue([]);
    fixtures.threadPlan.mockResolvedValue("CLARIFY");
    const answer = vi.spyOn(threadAnswers, "answerDevMmThread").mockResolvedValue({ state: "ANSWER", text: "Данные изменились" });
    try {
      const classify = vi.fn().mockResolvedValue({ intent: "ASSIGNED_PERSON", name: "Ивашкина", operation: "LIST" });
      const { worker } = setup(classify, enabled, undefined, undefined, undefined, undefined, vi.fn(), true, true);
      await worker.run();
      expect(fixtures.threadPlan).toHaveBeenCalledWith("@awp-bot какие задачи у Ивашкина?", fixtures.message, [], [
        { role: "USER", message: "@awp-bot какие задачи у Ивашкина?" },
      ]);
    } finally {
      answer.mockRestore();
    }
  });

  it("does not send private context to the model after access to current data is denied", async () => {
    fixtures.message = "@awp-bot какой статус?";
    fixtures.root.mockResolvedValue({ postId: "root", message: "@awp-bot какие задачи у Ивашкина?" });
    fixtures.threadReplies.mockResolvedValue([{ postId: "reply", sourcePostId: "root", message: "Ивашкин: QA-1" }]);
    fixtures.verifyReplies.mockRejectedValue(new Error("DEV_MM_POLL_AUTH_DENIED"));
    const answer = vi.spyOn(threadAnswers, "answerDevMmThread").mockResolvedValue({ state: "DENIED" });
    try {
      const classify = vi.fn().mockResolvedValue({ intent: "ASSIGNED_PERSON", name: "Ивашкина", operation: "LIST" });
      const { worker } = setup(classify, enabled, undefined, undefined, undefined, undefined, vi.fn(), true, true);
      await worker.run();
      expect(fixtures.threadPlan).not.toHaveBeenCalled();
      expect(fixtures.deliver).not.toHaveBeenCalled();
    } finally {
      answer.mockRestore();
    }
  });

  it("reuses the verified private choice and rechecks it immediately before delivery", async () => {
    fixtures.message = "@awp-bot а какой статус?";
    fixtures.root.mockResolvedValue({ postId: "root", message: "@awp-bot есть задачи на Ивашкин" });
    const choice = { bindingId: "binding", connectionId: "connection", loginDigest: `sha256:${"a".repeat(64)}` };
    fixtures.threadChoice.mockResolvedValue({ state: "SELECTED", choice });
    fixtures.threadPlan.mockResolvedValue("STATUS");
    const answer = vi.spyOn(threadAnswers, "answerDevMmThread").mockResolvedValue({ state: "ANSWER", text: "QA-1: BLOCKED" });
    const classify = vi.fn().mockImplementation(async (message: string) => message.includes("Ивашкин") ? { intent: "ASSIGNED_PERSON", name: "Ивашкин", operation: "COUNT" } : "UNKNOWN");
    try {
      const { worker } = setup(classify, enabled, undefined, undefined, undefined, undefined, vi.fn(), true);
      await worker.run();
      expect(answer).toHaveBeenCalledWith(expect.objectContaining({ selectedChoice: choice, action: "STATUS" }));
      const delivery = fixtures.deliver.mock.calls[0]![0] as { beforePrivateSend: () => Promise<boolean> };
      expect(await delivery.beforePrivateSend()).toBe(true);
      fixtures.threadChoice.mockResolvedValue({ state: "UNAVAILABLE" });
      expect(await delivery.beforePrivateSend()).toBe(false);
    } finally {
      answer.mockRestore();
    }
  });

  it("does not deliver a follow-up if access to the current tasks is denied", async () => {
    fixtures.message = "@awp-bot а какой номер задачи";
    fixtures.root.mockResolvedValue({ postId: "root", message: "@awp-bot есть задачи на Ивашкин" });
    fixtures.threadPlan.mockResolvedValue({ action: "LIST", classification: { intent: "ASSIGNED_PERSON", name: "Ивашкин", operation: "COUNT" } });
    vi.mocked(answerDevMmLiveNamedAssignee).mockResolvedValue({ state: "DENIED" });
    const { worker } = setup(vi.fn().mockImplementation(async (message: string) => message.includes("Ивашкин") ? { intent: "ASSIGNED_PERSON", name: "Ивашкин", operation: "COUNT" } : "UNKNOWN"), enabled, undefined, undefined, undefined, undefined, vi.fn(), true);
    await worker.run();
    expect(fixtures.deliver).not.toHaveBeenCalled();
    expect(fixtures.finish).toHaveBeenCalledWith(expect.anything(), "post", "DENIED");
  });

  it("rejects a named-assignee result if access changes before delivery", async () => {
    fixtures.message = "@awp-bot сколько задач у Иван Петров?";
    const classification = { intent: "ASSIGNED_PERSON", name: "Иван Петров", operation: "COUNT" };
    const fact = "По подтверждённой привязке Jira ivan: По данным AWP найдено задач: 3.";
    vi.mocked(answerDevMmLiveNamedAssignee)
      .mockResolvedValueOnce({ state: "ANSWER", text: fact })
      .mockResolvedValueOnce({ state: "DENIED" });
    const chat = vi.fn().mockResolvedValue({ answer: fact });
    const { worker } = setup(
      vi.fn().mockResolvedValue(classification),
      { ...enabled, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" },
      chat,
      undefined,
      undefined,
      undefined,
      vi.fn(),
      true,
    );
    await worker.run();
    const delivery = fixtures.deliver.mock.calls[0]![0] as { beforePrivateSend: () => Promise<boolean> };
    expect(await delivery.beforePrivateSend()).toBe(false);
  });

  it("answers a task description using authorized Jira facts only in a private message", async () => {
    fixtures.message = "@awp-bot какое описание QA-123?";
    const task = {
      key: "QA-123",
      title: "Тест",
      status: "В работе",
      description: "Проверить вход",
      assignee: "user",
    };
    const readTask = vi.fn().mockResolvedValue(task);
    const chat = vi.fn().mockResolvedValue({ answer: "Нужно проверить вход." });
    const { worker, manager } = setup(
      vi.fn().mockResolvedValue("TASK_DETAILS"),
      { ...enabled, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" },
      chat,
      undefined,
      undefined,
      readTask,
    );
    manager.query.mockResolvedValue([
      {
        classification_key: "INTERNAL",
        binding_id: "binding",
        connection_header_id: "connection",
        external_entity_id: "123",
      },
    ]);
    await worker.run();
    expect(chat).toHaveBeenCalledWith(fixtures.message, task);
    expect(fixtures.deliver).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Нужно проверить вход." }),
    );
    expect(fixtures.publicDeliver).not.toHaveBeenCalled();
  });

  it("does not deliver task data when access is revoked while the model answers", async () => {
    fixtures.message = "@awp-bot описание QA-123";
    const task = {
      key: "QA-123",
      title: "Тест",
      status: "Новая",
      description: "Текст",
      assignee: null,
    };
    const chat = vi.fn(async () => {
      vi.mocked(currentDevMmPollReadAuthority).mockResolvedValue({ state: "DENIED" });
      return { answer: "Текст" };
    });
    const { worker, manager } = setup(
      vi.fn().mockResolvedValue("TASK_DETAILS"),
      { ...enabled, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" },
      chat,
      undefined,
      undefined,
      vi.fn().mockResolvedValue(task),
    );
    manager.query.mockResolvedValue([
      {
        classification_key: "INTERNAL",
        binding_id: "binding",
        connection_header_id: "connection",
        external_entity_id: "123",
      },
    ]);
    await worker.run();
    expect(fixtures.deliver).not.toHaveBeenCalled();
    expect(fixtures.publicDeliver).not.toHaveBeenCalled();
  });

  it("does not read or send task data without access", async () => {
    fixtures.message = "@awp-bot описание QA-123";
    vi.mocked(currentDevMmPollReadAuthority).mockResolvedValue({ state: "DENIED" });
    const chat = vi.fn();
    const readTask = vi.fn();
    const { worker } = setup(
      vi.fn(),
      { ...enabled, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" },
      chat,
      undefined,
      undefined,
      readTask,
    );
    await worker.run();
    expect(readTask).not.toHaveBeenCalled();
    expect(chat).not.toHaveBeenCalled();
    expect(fixtures.deliver).not.toHaveBeenCalled();
  });

  it("uses verified Jira facts when the model is unavailable", async () => {
    fixtures.message = "@awp-bot описание QA-123";
    const task = {
      key: "QA-123",
      title: "Тест",
      status: "Новая",
      description: "Проверить вход",
      assignee: null,
    };
    const { worker, manager } = setup(
      vi.fn().mockResolvedValue("TASK_DETAILS"),
      { ...enabled, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" },
      vi.fn().mockRejectedValue(new Error("unavailable")),
      undefined,
      undefined,
      vi.fn().mockResolvedValue(task),
    );
    manager.query.mockResolvedValue([
      {
        classification_key: "INTERNAL",
        binding_id: "binding",
        connection_header_id: "connection",
        external_entity_id: "123",
      },
    ]);
    await worker.run();
    expect(fixtures.deliver).toHaveBeenCalledWith(
      expect.objectContaining({ text: "QA-123 — Тест. Описание: Проверить вход." }),
    );
    expect(fixtures.publicDeliver).not.toHaveBeenCalled();
  });

  it.each([
    ["jira-user", "QA-123: исполнитель Jira — jira-user."],
    [null, "QA-123: исполнитель не назначен."],
  ])("reads the task assignee privately after rechecking access", async (assignee, expected) => {
    fixtures.message = "@awp-bot исполнитель QA-123?";
    const readAssignee = vi.fn().mockResolvedValue(assignee);
    const { worker, manager } = setup(vi.fn().mockResolvedValue("ASSIGNEE"), enabled, undefined, undefined, readAssignee);
    manager.query.mockResolvedValue([
      {
        classification_key: "INTERNAL",
        binding_id: "binding",
        connection_header_id: "connection",
        external_entity_id: "123",
      },
    ]);
    await worker.run();
    expect(readAssignee).toHaveBeenCalledWith({
      connectionId: "connection",
      externalEntityId: "123",
    });
    expect(fixtures.deliver).toHaveBeenCalledWith(expect.objectContaining({ text: expected }));
    expect(fixtures.publicDeliver).not.toHaveBeenCalled();
  });

  it("does not deliver assignee data if access is revoked during the Jira read", async () => {
    fixtures.message = "@awp-bot исполнитель QA-123?";
    const readAssignee = vi.fn(async () => {
      vi.mocked(currentDevMmPollReadAuthority).mockResolvedValue({ state: "DENIED" });
      return "jira-user";
    });
    const { worker, manager } = setup(vi.fn().mockResolvedValue("ASSIGNEE"), enabled, undefined, undefined, readAssignee);
    manager.query.mockResolvedValue([
      {
        classification_key: "INTERNAL",
        binding_id: "binding",
        connection_header_id: "connection",
        external_entity_id: "123",
      },
    ]);
    await worker.run();
    expect(fixtures.deliver).not.toHaveBeenCalled();
    expect(fixtures.publicDeliver).not.toHaveBeenCalled();
  });

  it("reports an unavailable Jira read instead of saying the task is unassigned", async () => {
    fixtures.message = "@awp-bot исполнитель QA-123?";
    const readAssignee = vi.fn().mockRejectedValue(new Error("jira unavailable"));
    const { worker, manager } = setup(vi.fn().mockResolvedValue("ASSIGNEE"), enabled, undefined, undefined, readAssignee);
    manager.query.mockResolvedValue([
      {
        classification_key: "INTERNAL",
        binding_id: "binding",
        connection_header_id: "connection",
        external_entity_id: "123",
      },
    ]);
    await worker.run();
    expect(fixtures.deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Не удалось получить данные об исполнителе. Попробуйте позже.",
      }),
    );
  });

  it("polls at most every five seconds and pauses the lease accordingly", async () => {
    let now = 1_000;
    const classify = vi.fn().mockResolvedValue("UNKNOWN");
    const { worker } = setup(classify, enabled, undefined, () => now);
    await worker.run();
    expect(fixtures.pause).toHaveBeenLastCalledWith(expect.anything(), 5_000);
    now += 4_999;
    await worker.run();
    expect(classify).toHaveBeenCalledTimes(1);
    now += 1;
    await worker.run();
    expect(classify).toHaveBeenCalledTimes(2);
  });

  it("honours a longer Mattermost 429 pause", async () => {
    fixtures.deliver.mockResolvedValue({
      code: "RATE_LIMITED",
      httpStatus: 429,
      retryAfterMs: 60_000,
    });
    const { worker } = setup(vi.fn().mockResolvedValue("UNKNOWN"));
    await worker.run();
    expect(fixtures.pause).toHaveBeenCalledWith(expect.anything(), 60_000);
  });

  it("answers explicitly general messages only after checking and rechecking authority", async () => {
    fixtures.message = "@awp-bot сколько сантиметров в метре?";
    const chat = vi.fn().mockResolvedValue({ answer: "100 сантиметров" });
    await setup(
      vi.fn().mockResolvedValue("GENERAL"),
      { ...enabled, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" },
      chat,
    ).worker.run();
    expect(chat).toHaveBeenCalledOnce();
    expect(fixtures.publicDeliver.mock.calls[0]![0].text).toBe("100 сантиметров");
    expect(fixtures.deliver).not.toHaveBeenCalled();
    expect(currentDevMmPollReadAuthority).toHaveBeenCalledTimes(2);
  });

  it("does not deliver chat when access is revoked during the model call", async () => {
    vi.mocked(currentDevMmPollReadAuthority)
      .mockResolvedValueOnce(allowed)
      .mockResolvedValue({ state: "DENIED" });
    const chat = vi.fn().mockResolvedValue({ answer: "ответ" });
    await setup(
      vi.fn().mockResolvedValue("GENERAL"),
      { ...enabled, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" },
      chat,
    ).worker.run();
    expect(chat).toHaveBeenCalledOnce();
    expect(fixtures.deliver).not.toHaveBeenCalled();
    expect(fixtures.publicDeliver).not.toHaveBeenCalled();
  });

  it("does not deliver chat when the user binding changes during the model call", async () => {
    vi.mocked(currentDevMmPollReadAuthority)
      .mockResolvedValueOnce(allowed)
      .mockResolvedValue({ state: "ALLOWED", principalId: "different" });
    const chat = vi.fn().mockResolvedValue({ answer: "ответ" });
    await setup(
      vi.fn().mockResolvedValue("GENERAL"),
      { ...enabled, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" },
      chat,
    ).worker.run();
    expect(chat).toHaveBeenCalledOnce();
    expect(fixtures.deliver).not.toHaveBeenCalled();
    expect(fixtures.publicDeliver).not.toHaveBeenCalled();
    expect(fixtures.finish).toHaveBeenCalledWith(expect.anything(), "post", "DENIED");
  });

  it("keeps a task-related question private even if classified as general", async () => {
    fixtures.message = "@awp-bot что со статусом RNDB2C-2386?";
    await setup(
      vi.fn().mockResolvedValue("GENERAL"),
      { ...enabled, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" },
      vi.fn().mockResolvedValue({ answer: "не знаю" }),
    ).worker.run();
    expect(fixtures.publicDeliver).not.toHaveBeenCalled();
    expect(fixtures.deliver).toHaveBeenCalledOnce();
  });

  it("does not call chat without its independent flag", async () => {
    const chat = vi.fn();
    await setup(vi.fn().mockResolvedValue("GENERAL"), enabled, chat).worker.run();
    expect(chat).not.toHaveBeenCalled();
    expect(fixtures.deliver.mock.calls[0]![0].text).toContain("Не удалось получить ответ Hermes");
  });

  it.each(["UNKNOWN", "MINE", { intent: "GENERAL" }])(
    "does not chat for classification %s",
    async (classification) => {
      const chat = vi.fn();
      await setup(
        vi.fn().mockResolvedValue(classification),
        { ...enabled, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" },
        chat,
      ).worker.run();
      expect(chat).not.toHaveBeenCalled();
    },
  );

  it("uses Hermes to frame an authorized list and rechecks the same data before private delivery", async () => {
    fixtures.message = "@awp-bot какие сейчас есть задачи";
    const chat = vi.fn().mockResolvedValue({ answer: "Вот задачи проекта:\nQA-1 — Тест: NEW" });
    const { worker, manager } = setup(
      vi.fn().mockResolvedValue({ intent: "LIST_TASKS", scope: "PROJECT" }),
      { ...enabled, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" },
      chat,
    );
    manager.query.mockResolvedValue([
      {
        id: "id",
        external_key: "QA-1",
        title: "Тест",
        normalized_status: "NEW",
        state: "NEW",
        classification_key: "INTERNAL",
      },
    ]);
    await worker.run();
    expect(chat).toHaveBeenCalledWith(fixtures.message, undefined, {
      lines: ["QA-1 — Тест: NEW"],
      hasMore: false,
      scope: "PROJECT",
    });
    expect(manager.query).toHaveBeenCalledTimes(2);
    expect(fixtures.deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Последние задачи проекта в AWP:\nВот задачи проекта:\nQA-1 — Тест: NEW",
      }),
    );
    expect(fixtures.publicDeliver).not.toHaveBeenCalled();
  });

  it("does not deliver a list if rights are revoked during the model call", async () => {
    fixtures.message = "@awp-bot какие сейчас есть задачи";
    const chat = vi.fn(async () => {
      vi.mocked(currentDevMmPollReadAuthority).mockResolvedValue({ state: "DENIED" });
      return { answer: "QA-1 — Тест: NEW" };
    });
    const { worker, manager } = setup(
      vi.fn().mockResolvedValue({ intent: "LIST_TASKS", scope: "PROJECT" }),
      { ...enabled, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" },
      chat,
    );
    manager.query.mockResolvedValue([
      {
        id: "id",
        external_key: "QA-1",
        title: "Тест",
        normalized_status: "NEW",
        state: "NEW",
        classification_key: "INTERNAL",
      },
    ]);
    await worker.run();
    expect(fixtures.deliver).not.toHaveBeenCalled();
    expect(fixtures.publicDeliver).not.toHaveBeenCalled();
  });

  it("falls back to verified rows if the model changes or omits task facts", async () => {
    fixtures.message = "@awp-bot какие сейчас есть задачи";
    const chat = vi.fn().mockResolvedValue({ answer: "QA-1 — Тест: DONE" });
    const { worker, manager } = setup(
      vi.fn().mockResolvedValue({ intent: "LIST_TASKS", scope: "PROJECT" }),
      { ...enabled, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" },
      chat,
    );
    manager.query.mockResolvedValue([
      {
        id: "id",
        external_key: "QA-1",
        title: "Тест",
        normalized_status: "NEW",
        state: "NEW",
        classification_key: "INTERNAL",
      },
    ]);
    await worker.run();
    expect(fixtures.deliver).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Последние задачи проекта в AWP:\nQA-1 — Тест: NEW" }),
    );
  });

  it("does not deliver an old list if the data changes while Hermes is answering", async () => {
    fixtures.message = "@awp-bot какие сейчас есть задачи";
    const chat = vi.fn().mockResolvedValue({ answer: "QA-1 — Тест: NEW" });
    const { worker, manager } = setup(
      vi.fn().mockResolvedValue({ intent: "LIST_TASKS", scope: "PROJECT" }),
      { ...enabled, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" },
      chat,
    );
    const row = {
      id: "id",
      external_key: "QA-1",
      title: "Тест",
      normalized_status: "NEW",
      state: "NEW",
      classification_key: "INTERNAL",
    };
    manager.query
      .mockResolvedValueOnce([row])
      .mockResolvedValueOnce([{ ...row, normalized_status: "DONE" }]);
    await worker.run();
    expect(fixtures.deliver).not.toHaveBeenCalled();
    expect(fixtures.publicDeliver).not.toHaveBeenCalled();
  });

  it("reports a Hermes failure instead of falling back to command help", async () => {
    const chat = vi.fn().mockRejectedValue(new Error("secret"));
    await setup(
      vi.fn().mockResolvedValue("GENERAL"),
      { ...enabled, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" },
      chat,
    ).worker.run();
    expect(fixtures.deliver.mock.calls[0]![0].text).toContain("Не удалось получить ответ Hermes");
  });

  it("classifies after authorization and rechecks rights before reading data", async () => {
    const classify = vi.fn().mockResolvedValue({ intent: "LIST_TASKS", scope: "MINE" });
    const { worker, manager } = setup(classify);
    await worker.run();
    expect(classify).toHaveBeenCalledOnce();
    expect(currentDevMmPollReadAuthority).toHaveBeenCalledTimes(3);
    expect(manager.query).toHaveBeenCalledOnce();
    expect(fixtures.deliver.mock.calls[0]![0].text).toContain("не найдены");
  });

  it("executes a selected task search privately", async () => {
    fixtures.message = "@awp-bot покажи список задач которые в работе или новые";
    const { worker, manager } = setup(
      vi.fn().mockResolvedValue({
        intent: "SEARCH_TASKS",
        scope: "PROJECT",
        statuses: ["NEW", "IN_PROGRESS"],
      }),
    );
    await worker.run();
    expect(manager.query).toHaveBeenCalledOnce();
    expect(manager.query.mock.calls[0]![0]).toContain("ANY($3::text[])");
    expect(fixtures.deliver).toHaveBeenCalledOnce();
    expect(fixtures.publicDeliver).not.toHaveBeenCalled();
  });

  it.each(["UNKNOWN", "ASSIGNEE", "GENERAL"])(
    "does not infer a task list from wording when the classifier returns %s",
    async (classification) => {
      fixtures.message = "@awp-bot какие сейчас есть задачи";
      const classify = vi.fn().mockResolvedValue(classification);
      const chat = vi.fn();
      const { worker, manager } = setup(
        classify,
        { ...enabled, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" },
        chat,
      );
      await worker.run();
      expect(classify).toHaveBeenCalledOnce();
      expect(manager.query).not.toHaveBeenCalled();
      expect(fixtures.deliver).toHaveBeenCalledOnce();
      expect(fixtures.deliver.mock.calls[0]![0].text).not.toContain("QA-1");
      expect(fixtures.publicDeliver).not.toHaveBeenCalled();
      expect(chat).toHaveBeenCalledTimes(classification === "GENERAL" ? 1 : 0);
    },
  );

  it.each([
    "AWP_ENVIRONMENT",
    "AWP_SUPERADMIN_ENVIRONMENT",
    "AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED",
  ])("does not send text when %s is missing", async (flag) => {
    const classify = vi.fn();
    const { worker } = setup(classify, { ...enabled, [flag]: "" });
    await worker.run();
    expect(classify).not.toHaveBeenCalled();
  });

  it("does not use a local fallback when Hermes cannot classify a command", async () => {
    fixtures.message = "@awp-bot мои запросы";
    const classify = vi.fn().mockResolvedValue("UNKNOWN");
    await setup(classify).worker.run();
    expect(classify).toHaveBeenCalledOnce();
    expect(fixtures.deliver.mock.calls[0]![0].text).toContain("Не удалось понять запрос");
  });

  it("keeps a recognized task request private if Hermes classifies it as general", async () => {
    fixtures.message = "@awp-bot мои запросы";
    const chat = vi.fn().mockResolvedValue({ answer: "Уточните запрос" });
    await setup(
      vi.fn().mockResolvedValue("GENERAL"),
      { ...enabled, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" },
      chat,
    ).worker.run();
    expect(chat).toHaveBeenCalledOnce();
    expect(fixtures.publicDeliver).not.toHaveBeenCalled();
    expect(fixtures.deliver.mock.calls[0]![0].text).toBe("Уточните запрос");
  });

  it("does not replace an explicit assignee question with the author's requests", async () => {
    fixtures.message = "@awp-bot сколько задач на Алисе?";
    const { worker, manager } = setup(vi.fn().mockResolvedValue("MINE"));
    await worker.run();
    expect(manager.query).not.toHaveBeenCalled();
    expect(fixtures.deliver.mock.calls[0]![0].text).toContain("Не удалось понять запрос");
  });

  it("lets Hermes phrase the authorized list assigned to a Jira login privately", async () => {
    fixtures.message = "@awp-bot покажи задачи исполнителя jira:ivan";
    const chat = vi.fn().mockResolvedValue({ answer: "Нашёл:\nQA-1 — Задача: NEW" });
    const { worker, manager } = setup(
      vi.fn().mockResolvedValue({ intent: "ASSIGNED_LOGIN", login: "ivan", operation: "LIST" }),
      { ...enabled, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" },
      chat,
    );
    manager.query.mockResolvedValue([
      {
        id: "id",
        external_key: "QA-1",
        title: "Задача",
        normalized_status: "NEW",
        state: "NEW",
        classification_key: "INTERNAL",
        total: "1",
      },
    ]);
    await worker.run();
    expect(chat).toHaveBeenCalledWith(fixtures.message, undefined, {
      lines: ["QA-1 — Задача: NEW"],
      hasMore: false,
      scope: "ASSIGNED",
    });
    expect(fixtures.deliver.mock.calls[0]![0].text).toBe("Нашёл:\nQA-1 — Задача: NEW");
    expect(fixtures.publicDeliver).not.toHaveBeenCalled();
  });

  it.each(["UNBOUND", "DENIED"] as const)("does not classify if access is %s", async (state) => {
    vi.mocked(currentDevMmPollReadAuthority).mockResolvedValue({ state });
    const classify = vi.fn();
    await setup(classify).worker.run();
    expect(classify).not.toHaveBeenCalled();
  });

  it.each([new Error("offline"), new DOMException("timeout", "TimeoutError")])(
    "reports an error without falling back if Hermes fails",
    async (error) => {
      const { worker, manager } = setup(vi.fn().mockRejectedValue(error));
      await worker.run();
      expect(manager.query).not.toHaveBeenCalled();
      expect(fixtures.deliver.mock.calls[0]![0].text).toContain("Не удалось понять запрос");
    },
  );

  it("reports invalid model output without falling back", async () => {
    const { worker, manager } = setup(vi.fn().mockResolvedValue({ intent: "MINE", extra: true }));
    await worker.run();
    expect(manager.query).not.toHaveBeenCalled();
    expect(fixtures.deliver.mock.calls[0]![0].text).toContain("Не удалось понять запрос");
  });

  it("does not read or deliver when rights are revoked during classification", async () => {
    vi.mocked(currentDevMmPollReadAuthority)
      .mockResolvedValueOnce(allowed)
      .mockResolvedValue({ state: "DENIED" });
    const { worker, manager } = setup(vi.fn().mockResolvedValue("MINE"));
    await worker.run();
    expect(manager.query).not.toHaveBeenCalled();
    expect(fixtures.deliver).not.toHaveBeenCalled();
    expect(fixtures.finish).toHaveBeenCalledWith(expect.anything(), "post", "DENIED");
  });

  it("does not read or deliver when the binding changes during classification", async () => {
    vi.mocked(currentDevMmPollReadAuthority)
      .mockResolvedValueOnce(allowed)
      .mockResolvedValue({ state: "ALLOWED", principalId: "different" });
    const { worker, manager } = setup(vi.fn().mockResolvedValue("MINE"));
    await worker.run();
    expect(manager.query).not.toHaveBeenCalled();
    expect(fixtures.deliver).not.toHaveBeenCalled();
    expect(fixtures.finish).toHaveBeenCalledWith(expect.anything(), "post", "DENIED");
  });

  it("does not log the message or error contents when classification fails", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      fixtures.message = "@awp-bot secret-message-marker";
      await setup(vi.fn().mockRejectedValue(new Error("secret-error-marker"))).worker.run();
      expect(JSON.stringify(log.mock.calls)).not.toContain("secret-message-marker");
      expect(JSON.stringify(log.mock.calls)).not.toContain("secret-error-marker");
      expect(log).toHaveBeenCalledWith("DEV_MM_HERMES stage=CLASSIFIER code=FAILED");
    } finally {
      log.mockRestore();
    }
  });

  it("logs safe classifier and chat outcomes without exposing failures", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      fixtures.message = "@awp-bot сколько сантиметров в метре?";
      await setup(
        vi.fn().mockResolvedValue("GENERAL"),
        { ...enabled, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" },
        vi.fn().mockRejectedValue(new Error("secret-chat-error")),
      ).worker.run();
      expect(log).toHaveBeenCalledWith("DEV_MM_HERMES stage=CLASSIFIER code=GENERAL");
      expect(log).toHaveBeenCalledWith("DEV_MM_HERMES stage=CHAT code=FAILED");
      expect(JSON.stringify(log.mock.calls)).not.toContain("secret-chat-error");
      expect(JSON.stringify(log.mock.calls)).not.toContain(fixtures.message);
    } finally {
      log.mockRestore();
    }
  });
});
