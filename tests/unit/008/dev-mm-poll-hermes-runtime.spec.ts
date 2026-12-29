import { beforeEach, expect, it, vi } from "vitest";

import { RuntimeConfigurationRepository } from "../../../packages/platform-persistence-typeorm/src/runtime-configuration.repository.ts";
import type { DevMmAgentModel } from "../../../packages/runtime-composition/src/hermes/dev-mm-agent.ts";
import { devMmJiraToolDefinition } from "../../../packages/runtime-composition/src/hermes/dev-mm-jira-skill.ts";
import { createDevMmPollRuntime } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-runtime.ts";

const mocks = vi.hoisted(() => ({
  current: vi.fn(),
  fetch: vi.fn(),
  token: vi.fn(),
  createLoop: vi.fn(),
}));

vi.mock("../../../packages/runtime-composition/src/pilot/network-policy.ts", () => ({
  PinnedNetworkTransport: class {
    fetch = mocks.fetch;
  },
}));
vi.mock("../../../packages/runtime-composition/src/hermes/service-config.ts", () => ({
  hermesServiceToken: mocks.token,
}));
vi.mock(
  "../../../packages/runtime-composition/src/security/published-vault-authorization.ts",
  () => ({
    PublishedVaultSecretAuthorization: class {},
  }),
);
vi.mock("../../../packages/runtime-composition/src/security/vault-http-client.ts", () => ({
  VaultHttpClient: class {},
}));
vi.mock("../../../packages/runtime-composition/src/security/vault-secret-resolver.ts", () => ({
  VaultSecretResolver: class {},
  secretAllowedUseHash: vi.fn(),
}));
vi.mock(
  "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-authorization.ts",
  () => ({
    DevMmPollAuthorization: class {},
  }),
);
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-loop.ts", () => ({
  createDevMmPollLoop: mocks.createLoop,
}));

const validUntil = "2099-01-01T00:00:00.000Z";
const env = {
  AWP_ENVIRONMENT: "NON_PROD",
  AWP_SUPERADMIN_ENVIRONMENT: "dev",
  AWP_DEV_HERMES_MM_CLASSIFIER_ENABLED: "true",
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.current.mockResolvedValue({ projectIds: ["project"], validUntil });
  vi.spyOn(RuntimeConfigurationRepository.prototype, "current").mockImplementation(mocks.current);
  mocks.token.mockReturnValue("test-token-not-a-real-secret");
  mocks.createLoop.mockReturnValue({ run: vi.fn() });
});

async function classifier(runtimeEnv: NodeJS.ProcessEnv = env, agentSearch?: () => Promise<unknown>, assignment = false) {
  await createDevMmPollRuntime({
    source: {
      transaction: async (...args: unknown[]) =>
        await (args.at(-1) as (manager: object) => Promise<unknown>)({}),
    } as never,
    env: runtimeEnv,
    config: {
      connectors: [
        {
          grant: { binding: { provider: "MATTERMOST" } },
          credentials: [{ credential: { mapping: { use: { projectId: "project" } } } }],
        },
      ],
      vault: {},
    } as never,
    vaultNetwork: {} as never,
    credentials: {} as never,
    validUntil,
    ...(assignment ? { creation: {} as never, deployment: {} as never } : {}),
    ...(agentSearch ? { agentSearch } : {}),
  });
  return mocks.createLoop.mock.calls[0]![0].classify as (message: string) => Promise<string>;
}

it("rejects assignment configuration without public chat delivery", async () => {
  await expect(classifier({ ...env, AWP_DEV_HERMES_MM_AGENT_ENABLED: "true",
    AWP_DEV_MM_JIRA_ASSIGN_ENABLED: "true" }, undefined, true))
    .rejects.toThrow("DEV_MM_ASSIGN_RUNTIME_CONFIG_INVALID");
  expect(mocks.createLoop).not.toHaveBeenCalled();
});

it("exposes the remote agent only under the explicit dev flag", async () => {
  const search = vi.fn();
  await classifier(env, search);
  expect(mocks.createLoop.mock.calls[0]![0].agentModel).toBeUndefined();
  expect(mocks.createLoop.mock.calls[0]![0].agentSearch).toBeUndefined();
  mocks.createLoop.mockClear();
  mocks.fetch.mockResolvedValue(Response.json({ answer: "2" }));
  await classifier({ ...env, AWP_DEV_HERMES_MM_AGENT_ENABLED: "true" }, search);
  const model = mocks.createLoop.mock.calls[0]![0].agentModel as DevMmAgentModel;
  expect(mocks.createLoop.mock.calls[0]![0].agentSearch).toBe(search);
  const messages = [{ role: "user" as const, content: "1+1" }];
  await expect(model({ messages, tools: [devMmJiraToolDefinition], signal: new AbortController().signal }))
    .resolves.toEqual({ answer: "2" });
  expect(mocks.fetch).toHaveBeenCalledWith("http://hermes:3020/v1/dev/mm-classify", expect.objectContaining({
    body: JSON.stringify({ mode: "AGENT", messages }),
  }));
});

it("does not expose the agent model outside dev even when its flag is set", async () => {
  await classifier({ ...env, AWP_SUPERADMIN_ENVIRONMENT: "prod", AWP_DEV_HERMES_MM_AGENT_ENABLED: "true" });
  expect(mocks.createLoop.mock.calls[0]![0].agentModel).toBeUndefined();
});

it("uses the published policy and sends only the message to the exact classifier route", async () => {
  mocks.fetch.mockResolvedValue(Response.json({ intent: "MINE" }));
  const classify = await classifier();
  expect(await classify("мои обращения")).toBe("MINE");
  expect(mocks.current).toHaveBeenCalledTimes(2);
  expect(mocks.fetch).toHaveBeenCalledWith(
    "http://hermes:3020/v1/dev/mm-classify",
    expect.objectContaining({
      method: "POST",
      redirect: "error",
      body: JSON.stringify({ message: "мои обращения", mode: "TOOLS" }),
      headers: {
        authorization: "Bearer test-token-not-a-real-secret",
        "content-type": "application/json",
      },
      signal: expect.any(AbortSignal),
    }),
  );
});

it("sends thread context through the same published policy and validates its action", async () => {
  mocks.fetch.mockResolvedValue(Response.json({ action: "DESCRIPTION" }));
  await classifier();
  const loop = mocks.createLoop.mock.calls[0]![0] as {
    planThread: (rootMessage: string, message: string, history: string[], dialogue?: { role: "USER" | "BOT"; message: string }[]) => Promise<unknown>;
  };
  expect(await loop.planThread("задачи Иванова", "а описание?", [])).toEqual({ action: "DESCRIPTION" });
  expect(mocks.fetch).toHaveBeenCalledWith("http://hermes:3020/v1/dev/mm-classify", expect.objectContaining({
    body: JSON.stringify({ rootMessage: "задачи Иванова", message: "а описание?", mode: "THREAD" }),
  }));
  mocks.fetch.mockResolvedValue(Response.json({ action: "STATUS", taskKey: "QA-2" }));
  expect(await loop.planThread("задачи Иванова", "какой статус?", ["расскажи про QA-2"]))
    .toEqual({ action: "STATUS", taskKey: "QA-2" });
  mocks.fetch.mockResolvedValue(Response.json({ action: "STATUS", taskKey: "QA-2" }));
  expect(await loop.planThread("задачи Иванова", "какой статус?", [], [{ role: "BOT", message: "QA-2" }]))
    .toEqual({ action: "STATUS", taskKey: "QA-2" });
  expect(mocks.fetch).toHaveBeenLastCalledWith("http://hermes:3020/v1/dev/mm-classify", expect.objectContaining({
    body: JSON.stringify({ rootMessage: "задачи Иванова", message: "какой статус?", dialogue: [{ role: "BOT", message: "QA-2" }], mode: "THREAD" }),
  }));
  mocks.fetch.mockResolvedValue(Response.json({ action: "STATUS", taskKey: "QA-99" }));
  await expect(loop.planThread("задачи Иванова", "какой статус?", ["расскажи про QA-2"])).rejects.toThrow();
  mocks.fetch.mockResolvedValue(Response.json({ action: "DELETE" }));
  await expect(loop.planThread("задачи Иванова", "а описание?", [])).rejects.toThrow();
});

it("bounds direct history before sending and rejects invented contextual keys", async () => {
  await classifier();
  const loop = mocks.createLoop.mock.calls[0]![0] as {
    planDirect: (messages: { role: "USER" | "BOT"; message: string }[]) => Promise<unknown>;
  };
  const messages = [{ role: "BOT" as const, message: "Задача QA-2" }, { role: "USER" as const, message: "её статус?" }];
  mocks.fetch.mockResolvedValue(Response.json({ action: "STATUS", sourceIndex: 0, taskKey: "QA-2" }));
  expect(await loop.planDirect(messages)).toEqual({ action: "STATUS", sourceIndex: 0, taskKey: "QA-2" });
  expect(mocks.fetch).toHaveBeenCalledWith("http://hermes:3020/v1/dev/mm-classify", expect.objectContaining({
    body: JSON.stringify({ mode: "DIRECT", messages }),
  }));
  mocks.fetch.mockResolvedValue(Response.json({ action: "STATUS", sourceIndex: 0, taskKey: "QA-99" }));
  await expect(loop.planDirect(messages)).rejects.toThrow();
  mocks.fetch.mockClear();
  await expect(loop.planDirect(Array.from({ length: 51 }, () => messages[1]!))).rejects.toThrow();
  expect(mocks.fetch).not.toHaveBeenCalled();
});

it("preserves the validated task search action", async () => {
  const action = { intent: "SEARCH_TASKS", scope: "PROJECT", statuses: ["NEW", "IN_PROGRESS"] };
  mocks.fetch.mockResolvedValue(Response.json(action));
  const classify = await classifier();
  expect(await classify("покажи новые задачи")).toEqual(action);
});

it("preserves the validated unfiltered task list action", async () => {
  const action = { intent: "LIST_TASKS", scope: "PROJECT" };
  mocks.fetch.mockResolvedValue(Response.json(action));
  const classify = await classifier();
  expect(await classify("покажи все задачи проекта")).toEqual(action);
});

it("preserves a validated person action for the worker", async () => {
  const action = { intent: "ASSIGNED_PERSON", name: "Иване", operation: "COUNT" };
  mocks.fetch.mockResolvedValue(Response.json(action));
  const classify = await classifier();
  expect(await classify("сколько задач на Иване")).toEqual(action);
});

it("preserves a statuses-only person action from Hermes", async () => {
  const action = { intent: "ASSIGNED_PERSON", name: "Ива", operation: "STATUSES" };
  mocks.fetch.mockResolvedValue(Response.json(action));
  const classify = await classifier();
  expect(await classify("какие задачи у Ива выведи только статусы")).toEqual(action);
});

it("preserves the self-assignment action for the worker", async () => {
  const action = { intent: "ASSIGNED_SELF", operation: "COUNT" };
  mocks.fetch.mockResolvedValue(Response.json(action));
  const classify = await classifier();
  expect(await classify("есть ли на мне задачи?")).toEqual(action);
});

it.each([
  { projectIds: ["other"], validUntil },
  { projectIds: ["project", "other"], validUntil },
  { projectIds: ["project"], validUntil: "2098-01-01T00:00:00.000Z" },
])("rejects policy with the wrong scope or expiry", async (publication) => {
  const classify = await classifier();
  mocks.current.mockResolvedValue(publication);
  await expect(classify("message")).rejects.toThrow("DEV_MM_HERMES_POLICY_MISSING");
  expect(mocks.token).not.toHaveBeenCalled();
  expect(mocks.fetch).not.toHaveBeenCalled();
});

it.each([
  Response.json({ intent: "MINE", extra: "private" }),
  Response.json({ intent: "UNSUPPORTED" }),
  new Response("not-json", { headers: { "content-type": "application/json" } }),
  new Response(null, { status: 503 }),
])("rejects malformed or unsuccessful responses", async (response) => {
  mocks.fetch.mockResolvedValue(response);
  const classify = await classifier();
  await expect(classify("message")).rejects.toThrow();
});

it("propagates a transport timeout for the worker fallback", async () => {
  mocks.fetch.mockRejectedValue(new DOMException("timeout", "TimeoutError"));
  const classify = await classifier();
  await expect(classify("message")).rejects.toMatchObject({ name: "TimeoutError" });
});

it("checks a separate published policy before calling the chat route", async () => {
  await classifier();
  mocks.fetch.mockResolvedValue(Response.json({ answer: "100 сантиметров" }));
  const chat = mocks.createLoop.mock.calls[0]![0].chat as (message: string) => Promise<unknown>;
  expect(await chat("сколько сантиметров?")).toEqual({ answer: "100 сантиметров" });
  expect(mocks.current.mock.calls[1]![2]).toMatchObject({
    id: "dev-mm-hermes-chat-network",
    version: 1,
  });
  expect(mocks.fetch).toHaveBeenCalledWith(
    "http://hermes:3020/v1/dev/mm-chat",
    expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ message: "сколько сантиметров?" }),
    }),
  );
  mocks.current.mockResolvedValue({ projectIds: ["other"], validUntil });
  mocks.fetch.mockClear();
  await expect(chat("question")).rejects.toThrow("DEV_MM_HERMES_POLICY_MISSING");
  expect(mocks.fetch).not.toHaveBeenCalled();
});

it("sends authorized bounded list facts and validates the response", async () => {
  await classifier();
  const list = { lines: ["QA-1 — Тест: NEW"], hasMore: false, scope: "PROJECT" as const };
  const chat = mocks.createLoop.mock.calls[0]![0].chat as (
    message: string,
    task: undefined,
    facts: typeof list,
  ) => Promise<unknown>;
  mocks.fetch.mockResolvedValue(Response.json({ answer: "Вот задача:\nQA-1 — Тест: NEW" }));
  expect(await chat("какие задачи?", undefined, list)).toEqual({
    answer: "Вот задача:\nQA-1 — Тест: NEW",
  });
  expect(mocks.fetch).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ body: JSON.stringify({ message: "какие задачи?", list }) }),
  );
  mocks.fetch.mockResolvedValue(Response.json({ answer: "QA-1 — Тест: DONE" }));
  await expect(chat("какие задачи?", undefined, list)).rejects.toThrow();
});

it.each([
  { projectIds: ["project", "other"], validUntil },
  { projectIds: ["project"], validUntil: "2098-01-01T00:00:00.000Z" },
])("rejects invalid chat publication scope and expiry", async (publication) => {
  await classifier();
  const chat = mocks.createLoop.mock.calls[0]![0].chat as (message: string) => Promise<unknown>;
  mocks.current.mockResolvedValue(publication);
  await expect(chat("question")).rejects.toThrow("DEV_MM_HERMES_POLICY_MISSING");
  expect(mocks.token).not.toHaveBeenCalled();
  expect(mocks.fetch).not.toHaveBeenCalled();
});

it.each([
  Response.json({ answer: "ok", extra: "private" }),
  Response.json({ answer: "x".repeat(1501) }),
  new Response(null, { status: 503 }),
])("rejects malformed or unavailable chat responses", async (response) => {
  await classifier();
  const chat = mocks.createLoop.mock.calls[0]![0].chat as (message: string) => Promise<unknown>;
  mocks.fetch.mockResolvedValue(response);
  await expect(chat("question")).rejects.toThrow();
});
