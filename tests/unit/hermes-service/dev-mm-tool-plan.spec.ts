import { expect, it, vi } from "vitest";

import {
  parseDevMmToolPlan,
  planDevMmTools,
} from "../../../packages/runtime-composition/src/hermes/dev-mm-tool-plan.ts";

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
