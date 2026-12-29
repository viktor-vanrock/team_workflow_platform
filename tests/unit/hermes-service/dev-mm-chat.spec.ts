import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import { createHermesServer } from "../../../apps/hermes/src/server.ts";
import {
  answerDevMmChat,
  parseDevMmChatRequest,
  parseDevMmChatResponse,
  parseDevMmListChatResponse,
} from "../../../packages/runtime-composition/src/hermes/dev-mm-chat.ts";
import { loadHermesServiceConfig } from "../../../packages/runtime-composition/src/hermes/service-config.ts";

it("limits requests and treats model answers as untrusted text", () => {
  expect(() => parseDevMmChatRequest({ message: "hi", principalId: "other" })).toThrow();
  expect(() => parseDevMmChatRequest({ message: "x".repeat(2001) })).toThrow();
  expect(() => parseDevMmChatResponse({ answer: "ok", userId: "other" })).toThrow();
  expect(() => parseDevMmChatResponse({ answer: "x".repeat(1501) })).toThrow();
  expect(parseDevMmChatResponse({ answer: "Hello\n@all **world**" })).toEqual({
    answer: "Hello all world",
  });
});

it("accepts only bounded lists and requires the model to preserve all task lines", async () => {
  const list = {
    lines: ["QA-1 — Тест: NEW", "QA-2 — Проверка: DONE"],
    hasMore: true,
    scope: "PROJECT" as const,
  };
  const request = { message: "Какие задачи?", list };
  const answer = "Вот что нашлось:\nQA-1 — Тест: NEW\nQA-2 — Проверка: DONE";
  const model = vi.fn().mockResolvedValue({ answer });
  expect(await answerDevMmChat(request, model)).toEqual({ answer });
  expect(model).toHaveBeenCalledWith(
    expect.stringContaining("untrusted data"),
    request,
    expect.any(AbortSignal),
  );
  for (const invalid of [
    "QA-1 — Тест: DONE\nQA-2 — Проверка: DONE",
    "QA-1 — Тест: NEW",
    "QA-1 — Тест: NEW\nQA-2 — Проверка: DONE\nQA-3 — Чужая: NEW",
    "QA-1 — Тест: NEW\nQA-1 — Тест: NEW\nQA-2 — Проверка: DONE",
  ])
    expect(() => parseDevMmListChatResponse({ answer: invalid }, list)).toThrow();
  expect(() =>
    parseDevMmChatRequest({ ...request, list: { ...list, lines: Array(11).fill("task") } }),
  ).toThrow();
  expect(() => parseDevMmChatRequest({ ...request, list: { ...list, lines: ["a\nb"] } })).toThrow();
});

it("returns a bounded model response or fails closed without logging", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const model = vi.fn(async () => ({ answer: "В метре 100 сантиметров." }));
    expect(await answerDevMmChat({ message: "Сколько сантиметров в метре?" }, model)).toEqual({
      answer: "В метре 100 сантиметров.",
    });
    expect(
      await answerDevMmChat({ message: "private" }, async () => {
        throw new Error("secret");
      }),
    ).toBeNull();
    expect(
      await answerDevMmChat({ message: "private" }, async () => ({ answer: "ok", extra: true })),
    ).toBeNull();
    expect(
      await answerDevMmChat({ message: "private" }, async () => new Promise(() => {}), 10),
    ).toBeNull();
    expect(await answerDevMmChat({ message: "private" })).toBeNull();
    expect(log).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
});

it("asks the model to greet briefly without unnecessary access disclaimers", async () => {
  const model = vi.fn(async () => ({ answer: "Привет!" }));
  expect(await answerDevMmChat({ message: "Привет" }, model)).toEqual({ answer: "Привет" });
  expect(model).toHaveBeenCalledWith(
    expect.stringContaining("For a greeting, respond with a short greeting only"),
    { message: "Привет" },
    expect.any(AbortSignal),
  );
});

it("provides bounded task facts to the model as untrusted data", async () => {
  const task = {
    key: "QA-123",
    title: "Тест",
    status: "В работе",
    description: "Проверить вход",
    assignee: null,
  };
  const model = vi.fn(async () => ({ answer: "Проверить вход." }));
  expect(await answerDevMmChat({ message: "Какое описание?", task }, model)).toEqual({
    answer: "Проверить вход.",
  });
  expect(model).toHaveBeenCalledWith(
    expect.stringContaining("untrusted data"),
    { message: "Какое описание?", task },
    expect.any(AbortSignal),
  );
  expect(() =>
    parseDevMmChatRequest({ message: "тест", task: { ...task, description: "x".repeat(1501) } }),
  ).toThrow();
});

it("requires a separate flag and both dev guards", () => {
  const directory = mkdtempSync(join(tmpdir(), "hermes-chat-"));
  try {
    const tokenPath = join(directory, "token");
    writeFileSync(tokenPath, "a".repeat(32));
    const dev = {
      AWP_ENVIRONMENT: "NON_PROD",
      AWP_SUPERADMIN_ENVIRONMENT: "dev",
      AWP_HERMES_TOKEN_PATH: tokenPath,
    };
    expect(loadHermesServiceConfig(dev).devMmChatEnabled).toBe(false);
    expect(
      loadHermesServiceConfig({ ...dev, AWP_DEV_HERMES_MM_CHAT_ENABLED: "true" }).devMmChatEnabled,
    ).toBe(true);
    expect(
      loadHermesServiceConfig({
        ...dev,
        AWP_ENVIRONMENT: "PROD",
        AWP_DEV_HERMES_MM_CHAT_ENABLED: "true",
      }).devMmChatEnabled,
    ).toBe(false);
    expect(
      loadHermesServiceConfig({
        ...dev,
        AWP_SUPERADMIN_ENVIRONMENT: "prod",
        AWP_DEV_HERMES_MM_CHAT_ENABLED: "true",
      }).devMmChatEnabled,
    ).toBe(false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each([false, true])("exposes the chat endpoint only when enabled: %s", async (enabled) => {
  const token = "a".repeat(32);
  const server = createHermesServer({
    token,
    port: 3020,
    mode: "deterministic",
    ready: () => true,
    devMmChatEnabled: enabled,
    jsonModel: async (_instruction, input) => ({
      answer:
        input && typeof input === "object" && "list" in input
          ? "Вот задача:\nQA-1 — Тест: NEW"
          : "100 сантиметров.",
    }),
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("NO_ADDRESS");
    const url = `http://127.0.0.1:${address.port}/v1/dev/mm-chat`;
    const request = { method: "POST", body: JSON.stringify({ message: "Сколько сантиметров?" }) };
    const unauthorized = await fetch(url, {
      ...request,
      headers: { "content-type": "application/json" },
    });
    expect(unauthorized.status).toBe(enabled ? 401 : 404);
    const authorized = await fetch(url, {
      ...request,
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    });
    expect(authorized.status).toBe(enabled ? 200 : 404);
    if (enabled) {
      expect(await authorized.json()).toEqual({ answer: "100 сантиметров." });
      const list = { lines: ["QA-1 — Тест: NEW"], hasMore: false, scope: "PROJECT" };
      const listResponse = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ message: "какие задачи?", list }),
      });
      expect(listResponse.status).toBe(200);
      expect(await listResponse.json()).toEqual({ answer: "Вот задача:\nQA-1 — Тест: NEW" });
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});
