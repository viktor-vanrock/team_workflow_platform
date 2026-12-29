import { expect, it } from "vitest";

import { renderDevMmCreatePreview } from "../../../packages/runtime-composition/src/mattermost/dev-mm-create-preview.ts";

it("renders the full draft without allowing its text to escape the code block", () => {
  const text = renderDevMmCreatePreview({ summary: "Задача ``` @all", description: "строка\nстрока",
    priority: { id: "1", name: "Высокий" }, assignee: null, labels: ["awp"] });
  expect(text).toContain("Задача \\u0060\\u0060\\u0060 @all");
  expect(text).toContain('"assignee": null');
  expect(text).toContain('"awp"');
  expect(text.match(/```/gu)).toHaveLength(2);
});

it("shows human-readable task details without hiding the exact submitted data", () => {
  const text = renderDevMmCreatePreview({ projectKey: "TEST", priorityName: "Высокий", assigneeName: null,
    assigneePrincipalId: null, assigneeState: "UNASSIGNED", fields: { summary: "Название", description: "Строка\nДругая",
      labels: ["awp"], priority: { id: "7" }, assignee: null, customfield_1: { id: "2" } } });
  expect(text).toContain('Название: "Название"');
  expect(text).toContain('Приоритет: "Высокий"');
  expect(text).toContain('Исполнитель: "Без исполнителя"');
  expect(text).not.toContain("не найден в базе AWP");
  expect(text).toContain('"customfield_1"');
  expect(text).toContain("Подтвердите создание");
});

it("shows the task without claiming a priority was selected", () => {
  const text = renderDevMmCreatePreview({ projectKey: "TEST", priorityName: null, assigneeName: null,
    assigneePrincipalId: null, assigneeState: "UNASSIGNED", fields: { summary: "Название", description: "Описание",
      labels: ["awp"], assignee: null } });
  expect(text).toContain('Название: "Название"');
  expect(text).toContain('Исполнитель: "Без исполнителя"');
  expect(text).not.toContain("Приоритет:");
});

it("explains that a missing AWP assignee results in an unassigned task", () => {
  const text = renderDevMmCreatePreview({ projectKey: "TEST", priorityName: "Высокий", assigneeName: null,
    assigneePrincipalId: null, assigneeState: "NOT_FOUND", fields: { summary: "Название", description: "Описание",
      labels: ["awp"], priority: { id: "7" }, assignee: null } });
  expect(text).toContain("Указанный исполнитель не найден в базе AWP. Задача будет создана без исполнителя.");
  expect(text).toContain("Подтвердите создание");
});

it("rejects invalid or oversized drafts instead of showing a partial preview", () => {
  for (const draft of [null, [], "draft", { text: "a".repeat(4096) }, { value: 1n }])
    expect(() => renderDevMmCreatePreview(draft)).toThrow("DEV_MM_CREATE_PREVIEW_INVALID");
});

it("rejects a preview whose serialized UTF-8 size would prevent confirmation", () => {
  expect(() => renderDevMmCreatePreview({ value: "я".repeat(3600) })).toThrow("DEV_MM_CREATE_PREVIEW_INVALID");
});
