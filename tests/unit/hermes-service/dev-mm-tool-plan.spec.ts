import { expect, it, vi } from "vitest";

import {
  parseDevMmContextClassification,
  parseDevMmDirectMessages,
  parseDevMmDirectPlan,
  parseDevMmThreadAction,
  parseDevMmThreadPlan,
  parseDevMmToolPlan,
  planDevMmDirect,
  planDevMmThread,
  planDevMmTools,
} from "../../../packages/runtime-composition/src/hermes/dev-mm-tool-plan.ts";
import { HermesModelFailure } from "../../../packages/runtime-composition/src/hermes/failure.ts";

it("accepts contextual identities only when literally present in their source question", () => {
  const name = { intent: "ASSIGNED_PERSON", name: "Иванова", operation: "LIST" };
  expect(parseDevMmContextClassification(name, "какие задачи у Иванова?")).toEqual(name);
  expect(() => parseDevMmContextClassification(name, "какие задачи у Петрова?")).toThrow();
  const login = { intent: "ASSIGNED_LOGIN", login: "ivanov", operation: "COUNT" };
  expect(parseDevMmContextClassification(login, "сколько задач jira:ivanov?")).toEqual(login);
  expect(() => parseDevMmContextClassification(login, "сколько задач jira:petrov?")).toThrow();
});

it("understands private follow-ups using role-labelled history without trusting the model's identifiers", async () => {
  const messages = [
    { role: "USER" as const, message: "какие задачи у Иванова?" },
    { role: "BOT" as const, message: "Иванов: AWP-123 — сделано" },
    { role: "USER" as const, message: "какой статус?" },
  ];
  const model = vi.fn().mockResolvedValue({ action: "STATUS", sourceIndex: 0, taskKey: "awp-123" });
  expect(await planDevMmDirect(messages, model)).toEqual({ action: "STATUS", sourceIndex: 0, taskKey: "AWP-123" });
  expect(model.mock.calls[0]?.[1]).toEqual({ messages });
  expect(parseDevMmDirectPlan({ action: "STATUS", sourceIndex: 1 }, messages)).toEqual({ action: "STATUS", sourceIndex: 1 });
  for (const response of [
    { action: "STATUS", sourceIndex: 2 },
    { action: "STATUS", sourceIndex: -1 }, { action: "STATUS", sourceIndex: 0, taskKey: "AWP-999" },
    { action: "COUNT", sourceIndex: 0, taskKey: "AWP-123" }, { action: "INDEPENDENT", sourceIndex: 0 },
    { action: "DELETE", sourceIndex: 0 },
  ]) expect(() => parseDevMmDirectPlan(response, messages)).toThrow();
  expect(await planDevMmDirect(messages, async () => ({ action: "DELETE" }))).toEqual({ action: "UNAVAILABLE" });
  expect(await planDevMmDirect(messages, async () => await new Promise(() => {}), 5)).toEqual({ action: "UNAVAILABLE" });
});

it("preserves a person classification in the same private dialogue plan", async () => {
  const messages = [
    { role: "USER" as const, message: "какие задачи у Иванова?" },
    { role: "BOT" as const, message: "Иванов: AWP-123" },
    { role: "USER" as const, message: "какой статус?" },
  ];
  const classification = { intent: "ASSIGNED_PERSON", name: "Иванова", operation: "LIST" };
  const model = vi.fn().mockResolvedValue({ action: "STATUS", sourceIndex: 1, taskKey: "AWP-123", classification });
  expect(await planDevMmDirect(messages, model)).toEqual({ action: "STATUS", sourceIndex: 1, taskKey: "AWP-123", classification });
  expect(model).toHaveBeenCalledOnce();
  expect(() => parseDevMmDirectPlan({ action: "STATUS", sourceIndex: 0, classification: { ...classification, name: "@everyone" } }, messages)).toThrow();
});

it("strictly bounds private history and requires the current message to be from the user", () => {
  const user = { role: "USER", message: "вопрос" };
  for (const value of [[], Array.from({ length: 51 }, () => user), [{ role: "BOT", message: "ответ" }],
    [{ ...user, authorId: "foreign" }], [{ role: "ADMIN", message: "текст" }],
    [user, { ...user, message: "я".repeat(2001) }], Array.from({ length: 4 }, () => ({ ...user, message: "a".repeat(2000) }))])
    expect(() => parseDevMmDirectMessages(value)).toThrow();
  expect(parseDevMmDirectMessages([user])).toEqual([user]);
});

it("bounds the thread model to a single whitelisted action", async () => {
  const request = { rootMessage: "Есть задачи на Иванове?", message: "А какие у них номера?" };
  const model = vi.fn().mockResolvedValue({ action: "LIST" });
  expect(await planDevMmThread(request, model)).toEqual({ action: "LIST" });
  expect(model.mock.calls[0]?.[1]).toEqual({ message: "История:\nПользователь: Есть задачи на Иванове?\n\nТекущий вопрос пользователя: А какие у них номера?" });
  expect(() => parseDevMmThreadAction({ action: "LIST", key: "QA-1" })).toThrow();
  expect(await planDevMmThread(request, async () => ({ action: "DELETE" }))).toEqual({ action: "UNAVAILABLE" });
  expect(await planDevMmThread(request, async () => await new Promise(() => {}), 5)).toEqual({ action: "UNAVAILABLE" });
});

it("accepts a general thread answer in the same model response", async () => {
  const request = { rootMessage: "1+1", message: "3+3", dialogue: [
    { role: "USER" as const, message: "1+1" }, { role: "BOT" as const, message: "2" },
  ] };
  const model = vi.fn().mockResolvedValue({ action: "CHAT", answer: "6" });
  expect(await planDevMmThread(request, model)).toEqual({ action: "CHAT", answer: "6" });
  expect(model).toHaveBeenCalledOnce();
  expect(() => parseDevMmThreadPlan({ action: "CHAT" }, [])).toThrow();
  expect(() => parseDevMmThreadPlan({ action: "CHAT", answer: "6", taskKey: "QA-1" }, [])).toThrow();
});

it("puts a chronological transcript in one model message without duplicating the root or history", async () => {
  const model = vi.fn().mockResolvedValue({ action: "CHAT", answer: "Тебя зовут Саша" });
  await expect(planDevMmThread({
    rootMessage: "Привет, я Саша", message: "Как меня зовут?", history: ["Сегодня пятница"], dialogue: [
      { role: "USER", message: "Привет, я Саша" }, { role: "BOT", message: "Привет" },
      { role: "USER", message: "Сегодня пятница" }, { role: "BOT", message: "Да.\nХорошего дня!" },
    ],
  }, model)).resolves.toEqual({ action: "CHAT", answer: "Тебя зовут Саша" });
  expect(model).toHaveBeenCalledOnce();
  expect(model.mock.calls[0]?.[1]).toEqual({ message: [
    "История:", "Пользователь: Привет, я Саша", "Бот: Привет", "Пользователь: Сегодня пятница",
    "Бот: Да.", "  Хорошего дня!", "", "Текущий вопрос пользователя: Как меня зовут?",
  ].join("\n") });
});

it("accepts harmless optional nulls and a general chat classification without retrying", async () => {
  const model = vi.fn().mockResolvedValue({ action: "CHAT", answer: "6", taskKey: null, classification: { intent: "GENERAL" } });
  expect(await planDevMmThread({ rootMessage: "1+1", message: "3+3" }, model)).toEqual({ action: "CHAT", answer: "6" });
  expect(model).toHaveBeenCalledOnce();
});

it("accepts a previously delivered task list in a thread even if it exceeds the user message limit", async () => {
  const request = { rootMessage: "Какие задачи у Иванова?", message: "Какой статус QA-1?", dialogue: [
    { role: "BOT" as const, message: `QA-1 — ${"з".repeat(2100)}: NEW` },
  ] };
  const model = vi.fn().mockResolvedValue({ action: "STATUS", taskKey: "QA-1" });
  expect(await planDevMmThread(request, model)).toEqual({ action: "STATUS", taskKey: "QA-1" });
  expect(model).toHaveBeenCalledOnce();
  await expect(planDevMmThread({ ...request, dialogue: [{ role: "USER", message: request.dialogue[0]!.message }] }, model)).rejects.toThrow();
  await expect(planDevMmThread({ ...request, dialogue: [{ role: "BOT", message: "з".repeat(4097) }] }, model)).rejects.toThrow();
  expect(model).toHaveBeenCalledOnce();
});

it("retries one invalid thread plan without trusting an invented task key", async () => {
  const request = { rootMessage: "задачи Иванова", message: "статус?", dialogue: [
    { role: "USER" as const, message: "задачи Иванова" }, { role: "BOT" as const, message: "QA-1" },
  ] };
  const model = vi.fn().mockResolvedValueOnce({ action: "STATUS", taskKey: "QA-999" })
    .mockResolvedValueOnce({ action: "STATUS", taskKey: "QA-1" });
  expect(await planDevMmThread(request, model)).toEqual({ action: "STATUS", taskKey: "QA-1" });
  expect(model).toHaveBeenCalledTimes(2);
  expect(model.mock.calls[1]?.[1]).toEqual(model.mock.calls[0]?.[1]);
  expect(model.mock.calls[1]?.[0]).not.toContain("QA-999");
});

it("retries a model format failure once within the same deadline", async () => {
  const model = vi.fn().mockRejectedValueOnce(new HermesModelFailure({ reasonCode: "MODEL_FORMAT_ERROR" }))
    .mockResolvedValueOnce({ action: "CHAT", answer: "6" });
  expect(await planDevMmThread({ rootMessage: "1+1", message: "3+3" }, model)).toEqual({ action: "CHAT", answer: "6" });
  expect(model).toHaveBeenCalledTimes(2);
  const repeated = vi.fn().mockRejectedValue(new HermesModelFailure({ reasonCode: "MODEL_FORMAT_ERROR" }));
  expect(await planDevMmThread({ rootMessage: "1+1", message: "3+3" }, repeated)).toEqual({ action: "UNAVAILABLE" });
  expect(repeated).toHaveBeenCalledTimes(2);
});

it("reports invalid thread and direct plans as format errors without exposing content", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const request = { rootMessage: "private root", message: "private question" };
    expect(await planDevMmThread(request, async () => ({ action: "DELETE" }))).toEqual({ action: "UNAVAILABLE" });
    expect(await planDevMmDirect([{ role: "USER", message: "private question" }], async () => ({ action: "DELETE" }))).toEqual({ action: "UNAVAILABLE" });
    expect(warn).toHaveBeenCalledWith("DEV_MM_HERMES_MODEL stage=THREAD code=MODEL_FORMAT_ERROR httpStatus=0");
    expect(warn).toHaveBeenCalledWith("DEV_MM_HERMES_MODEL stage=DIRECT code=MODEL_FORMAT_ERROR httpStatus=0");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
  } finally {
    warn.mockRestore();
  }
});

it("distinguishes invalid model envelopes from invalid plans without logging their content", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const request = { rootMessage: "private root", message: "private question" };
    await planDevMmThread(request, async () => ({ action: "CHAT", answer: "private answer", classification: {} }));
    await planDevMmThread(request, async () => ({ action: "STATUS", taskKey: "QA-999" }));
    await planDevMmThread(request, async () => { throw new HermesModelFailure({ reasonCode: "MODEL_FORMAT_ERROR" }); });
    expect(warn).toHaveBeenCalledWith("DEV_MM_THREAD_FORMAT source=PLAN reason=CHAT_FIELDS");
    expect(warn).toHaveBeenCalledWith("DEV_MM_THREAD_FORMAT source=PLAN reason=TASK_KEY_NOT_IN_CONTEXT");
    expect(warn).toHaveBeenCalledWith("DEV_MM_THREAD_FORMAT source=MODEL reason=RESPONSE_INVALID");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("QA-999");
  } finally { warn.mockRestore(); }
});

it("accepts a task key only if it literally appears in the current or earlier user message", () => {
  expect(parseDevMmThreadPlan({ action: "STATUS", taskKey: "qa-2" }, ["Покажи QA-2"])).toEqual({ action: "STATUS", taskKey: "QA-2" });
  expect(() => parseDevMmThreadPlan({ action: "STATUS", taskKey: "QA-1" }, ["Покажи QA-2"])).toThrow();
  expect(() => parseDevMmThreadPlan({ action: "STATUS", taskKey: "QA-1" }, ["Покажи X-QA-1"])).toThrow();
});

it("uses confirmed role-labelled bot replies as task-key context without accepting invented keys", async () => {
  const request = { rootMessage: "Какие задачи у Иванова?", message: "Какой статус?", dialogue: [
    { role: "USER" as const, message: "Какие задачи у Иванова?" },
    { role: "BOT" as const, message: "Иванов: QA-1" },
  ] };
  const model = vi.fn().mockResolvedValue({ action: "STATUS", taskKey: "QA-1" });
  expect(await planDevMmThread(request, model)).toEqual({ action: "STATUS", taskKey: "QA-1" });
  expect(model.mock.calls[0]?.[1]).toEqual({ message: "История:\nПользователь: Какие задачи у Иванова?\nБот: Иванов: QA-1\n\nТекущий вопрос пользователя: Какой статус?" });
  expect(await planDevMmThread(request, async () => ({ action: "STATUS", taskKey: "QA-9" }))).toEqual({ action: "UNAVAILABLE" });
  await expect(planDevMmThread({ ...request, dialogue: [{ role: "ADMIN" as never, message: "x" }] }, model)).rejects.toThrow();
});

it("returns the thread action and source classification together", async () => {
  const classification = { intent: "ASSIGNED_PERSON", name: "Иванова", operation: "LIST" };
  const model = vi.fn().mockResolvedValue({ action: "STATUS", taskKey: "QA-1", classification });
  const request = { rootMessage: "Какие задачи у Иванова?", message: "Какой статус?", dialogue: [
    { role: "USER" as const, message: "Какие задачи у Иванова?" },
    { role: "BOT" as const, message: "Иванов: QA-1" },
  ] };
  expect(await planDevMmThread(request, model)).toEqual({ action: "STATUS", taskKey: "QA-1", classification });
  expect(model).toHaveBeenCalledOnce();
});

it("reports safe classification shape for both invalid model attempts without logging model values", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const model = vi.fn()
      .mockResolvedValueOnce({ action: "STATUS", classification: { intent: "ASSIGNED_PERSON", name: "private name 123", operation: "STATUS", unexpected: "private data" } })
      .mockResolvedValueOnce({ action: "STATUS", classification: { intent: "ASSIGNED_PERSON", name: "Иванова" } });
    await expect(planDevMmThread({ rootMessage: "Задачи Иванова", message: "Какой статус?" }, model)).resolves.toEqual({ action: "UNAVAILABLE" });
    expect(warn).toHaveBeenCalledWith("DEV_MM_THREAD_ATTEMPT attempt=1 outcome=INVALID reason=CLASSIFICATION_INVALID");
    expect(warn).toHaveBeenCalledWith("DEV_MM_THREAD_CLASSIFICATION attempt=1 shape=OBJECT intent=ASSIGNED_PERSON fields=41 extra=1 operation=OTHER name=INVALID login=MISSING scope=MISSING statuses=MISSING");
    expect(warn).toHaveBeenCalledWith("DEV_MM_THREAD_CLASSIFICATION attempt=2 shape=OBJECT intent=ASSIGNED_PERSON fields=9 extra=0 operation=MISSING name=VALID login=MISSING scope=MISSING statuses=MISSING");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("Иванова");
  } finally { warn.mockRestore(); }
});

it("retries a normalized surname from a bot reply and preserves the literal earlier question", async () => {
  const request = { rootMessage: "@awp-bot какие задачи у Ивашки", message: "@awp-bot какие статусы его задач", dialogue: [
    { role: "USER" as const, message: "@awp-bot какие задачи у Ивашки" },
    { role: "BOT" as const, message: "Ивашкин: QA-1 — задача: NEW" },
  ] };
  const model = vi.fn()
    .mockResolvedValueOnce({ action: "STATUSES", classification: { intent: "ASSIGNED_PERSON", name: "Ивашкин", operation: "STATUSES" } })
    .mockResolvedValueOnce({ action: "STATUSES", classification: { intent: "ASSIGNED_PERSON", name: "Ивашки", operation: "STATUSES" } });
  expect(await planDevMmThread(request, model)).toEqual({ action: "STATUSES", classification: { intent: "ASSIGNED_PERSON", name: "Ивашки", operation: "STATUSES" } });
  expect(model).toHaveBeenCalledTimes(2);
  expect(await planDevMmThread(request, async () => ({ action: "STATUS", taskKey: "QA-1", classification: { intent: "ASSIGNED_PERSON", name: "Ивашки", operation: "LIST" } })))
    .toEqual({ action: "STATUS", taskKey: "QA-1", classification: { intent: "ASSIGNED_PERSON", name: "Ивашки", operation: "LIST" } });
  expect(await planDevMmThread({ ...request, message: "какой статус QA-1?" }, async () => ({ action: "STATUS", taskKey: "QA-1" })))
    .toEqual({ action: "STATUS", taskKey: "QA-1" });
});

it("passes statuses-only output selected by Hermes for a named person and a login", async () => {
  for (const [message, plan, expected] of [
    ["@awp-bot какие задачи у Ива выведи только статусы", { tool: "assigned_to_person", name: "Ива", operation: "STATUSES" }, { intent: "ASSIGNED_PERSON", name: "Ива", operation: "STATUSES" }],
    ["Покажи только состояния задач jira:ivan", { tool: "assigned_to_login", login: "ivan", operation: "STATUSES" }, { intent: "ASSIGNED_LOGIN", login: "ivan", operation: "STATUSES" }],
  ] as const) {
    const model = vi.fn().mockResolvedValue(plan);
    expect(await planDevMmTools({ message }, model)).toEqual(expected);
    expect(model).toHaveBeenCalledOnce();
  }
  expect(() => parseDevMmToolPlan({ tool: "assigned_to_person", name: "Петров", operation: "STATUSES" }, "статусы задач Иванова" )).toThrow();
});

it("does not repeat a thread model request after a server error", async () => {
  const request = { rootMessage: "Какие задачи у Иванова?", message: "Какой номер?" };
  const failure = new HermesModelFailure({ reasonCode: "MODEL_HTTP_ERROR", httpStatus: 500 });
  const model = vi.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce({ action: "LIST" });
  expect(await planDevMmThread(request, model)).toEqual({ action: "UNAVAILABLE" });
  expect(model).toHaveBeenCalledOnce();
  const unavailable = vi.fn().mockRejectedValue(failure);
  expect(await planDevMmThread(request, unavailable)).toEqual({ action: "UNAVAILABLE" });
  expect(unavailable).toHaveBeenCalledOnce();
  const denied = vi.fn().mockRejectedValue(new HermesModelFailure({ reasonCode: "MODEL_HTTP_ERROR", httpStatus: 401 }));
  expect(await planDevMmThread(request, denied)).toEqual({ action: "UNAVAILABLE" });
  expect(denied).toHaveBeenCalledOnce();
});

it.each([
  [{ tool: "chat" }, { intent: "GENERAL" }],
  [
    { tool: "assigned_to_me", operation: "COUNT" },
    { intent: "ASSIGNED_SELF", operation: "COUNT" },
  ],
  [
    { tool: "assigned_to_person", name: "Иванова", operation: "COUNT" },
    { intent: "ASSIGNED_PERSON", name: "Иванова", operation: "COUNT" },
  ],
  [{ tool: "task_status" }, { intent: "STATUS" }],
  [
    { tool: "list_tasks", scope: "PROJECT" },
    { intent: "LIST_TASKS", scope: "PROJECT" },
  ],
])("selects only an allowed tool and bounded arguments", (plan, expected) => {
  expect(parseDevMmToolPlan(plan, "сколько задач у Иванова?")).toEqual(expected);
});

it("rejects invented names, arbitrary tools, identities and unsupported filters", () => {
  for (const plan of [
    { tool: "assigned_to_person", name: "Петрова", operation: "COUNT" },
    { tool: "delete_task" },
    { tool: "assigned_to_me", operation: "COUNT", principalId: "another" },
    { tool: "list_tasks", scope: "OTHER" },
    { tool: "assigned_to_me", operation: "COUNT", statuses: ["DONE"] },
  ])
    expect(() => parseDevMmToolPlan(plan, "сколько задач у Иванова?")).toThrow();
});

it("accepts a Jira login with or without a prefix only when it appears literally", () => {
  const plan = { tool: "assigned_to_login", login: "ivan", operation: "COUNT" };
  expect(parseDevMmToolPlan(plan, "сколько задач у jira:ivan?")).toEqual({
    intent: "ASSIGNED_LOGIN",
    login: "ivan",
    operation: "COUNT",
  });
  expect(() => parseDevMmToolPlan(plan, "сколько задач у jira:anna?")).toThrow();
  expect(() => parseDevMmToolPlan(plan, "jira:ivan или jira:anna")).toThrow();
  expect(parseDevMmToolPlan(plan, "@awp-bot сколько задач на ivan?")).toEqual({
    intent: "ASSIGNED_LOGIN",
    login: "ivan",
    operation: "COUNT",
  });
  expect(() => parseDevMmToolPlan(plan, "сколько задач на ivan2?")).toThrow();
  expect(() => parseDevMmToolPlan(plan, "сколько задач на @ivan?")).toThrow();
});

it("asks the model to choose a tool and fails closed on malformed results or timeout", async () => {
  const model = vi.fn(async () => ({ tool: "assigned_to_me", operation: "COUNT" }));
  expect(await planDevMmTools({ message: "есть ли на мне задачи?" }, model)).toEqual({
    intent: "ASSIGNED_SELF",
    operation: "COUNT",
  });
  expect(model).toHaveBeenCalledOnce();
  expect(
    await planDevMmTools({ message: "привет" }, async () => ({ tool: "chat" }), 2000, true),
  ).toEqual({ intent: "GENERAL" });
  expect(await planDevMmTools({ message: "привет" }, async () => ({ tool: "chat" }))).toEqual({
    intent: "UNKNOWN",
  });
  expect(await planDevMmTools({ message: "привет" }, async () => ({ tool: "admin" }))).toEqual({
    intent: "UNKNOWN",
  });
  expect(
    await planDevMmTools({ message: "привет" }, async () => await new Promise(() => {}), 5),
  ).toEqual({ intent: "UNKNOWN" });
});

it("reports an invalid model plan as a format error rather than a network error", async () => {
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(await planDevMmTools({ message: "привет" }, async () => ({ intent: "GENERAL" }))).toEqual({
      intent: "UNKNOWN",
    });
    expect(warning).toHaveBeenCalledWith(
      "DEV_MM_HERMES_MODEL stage=CLASSIFIER code=MODEL_FORMAT_ERROR httpStatus=0",
    );
  } finally {
    warning.mockRestore();
  }
});
