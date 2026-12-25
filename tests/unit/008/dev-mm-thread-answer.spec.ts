import { beforeEach, expect, it, vi } from "vitest";

import { devMmDialogueLoginDigest } from "../../../packages/runtime-composition/src/mattermost/dev-mm-dialogue-choice.ts";
import { readDevMmLiveAssignees } from "../../../packages/runtime-composition/src/mattermost/dev-mm-live-assignees.ts";
import { answerDevMmThread } from "../../../packages/runtime-composition/src/mattermost/dev-mm-thread-answer.ts";

vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-live-assignees.ts", () => ({ readDevMmLiveAssignees: vi.fn() }));

const task = { binding_id: "binding", connection_id: "connection", external_entity_id: "1", classification: "INTERNAL", external_key: "QA-1", title: "Задача", status: "NEW" };
const assignee = { connectionId: "connection", login: "ivan", displayName: "Иван Ивашкин", tasks: [task] };
const readTask = vi.fn();
const input = {
  source: {} as never, env: {}, authorId: "author", principalId: "principal",
  rootMessage: "Сколько задач на Ивашкине?", message: "Какое описание?",
  classification: { intent: "ASSIGNED_PERSON", name: "Ивашкине", operation: "COUNT" },
  action: "DESCRIPTION" as const, readIdentity: vi.fn(), readTask,
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(readDevMmLiveAssignees).mockResolvedValue({ state: "OK", assignees: [assignee] });
  readTask.mockResolvedValue({ key: "QA-1", title: "Задача", status: "BLOCKED", description: "Детали", assignee: "Иван" });
});

it("reads description and status for the unique task and rechecks assignments", async () => {
  expect(await answerDevMmThread(input)).toEqual({ state: "ANSWER", text: "QA-1 — Задача. Описание: Детали." });
  expect(readDevMmLiveAssignees).toHaveBeenCalledTimes(2);
  expect(await answerDevMmThread({ ...input, message: "А каков её статус?", action: "STATUS" })).toEqual({ state: "ANSWER", text: "QA-1 — Задача: BLOCKED." });
});

it("returns only verified task numbers when requested", async () => {
  vi.mocked(readDevMmLiveAssignees).mockResolvedValue({ state: "OK", assignees: [{ ...assignee, tasks: [task, { ...task, binding_id: "other", external_key: "QA-2" }] }] });
  expect(await answerDevMmThread({ ...input, action: "KEYS" })).toEqual({ state: "ANSWER", text: "QA-1\nQA-2" });
  vi.mocked(readDevMmLiveAssignees).mockResolvedValue({ state: "OK", assignees: [{ ...assignee, tasks: [{ ...task, external_key: null }] }] });
  expect(await answerDevMmThread({ ...input, action: "KEYS" })).toMatchObject({ text: expect.stringContaining("Не удалось") });
});

it("returns statuses for the verified person without exposing task names or keys", async () => {
  vi.mocked(readDevMmLiveAssignees).mockResolvedValue({ state: "OK", assignees: [{ ...assignee, tasks: [task, { ...task, binding_id: "other", external_key: "QA-2", status: "BLOCKED" }] }] });
  expect(await answerDevMmThread({ ...input, message: "Только статусы", action: "STATUSES" })).toEqual({ state: "ANSWER", text: "NEW\nBLOCKED" });
  expect(readDevMmLiveAssignees).toHaveBeenCalledTimes(2);
  expect(readTask).not.toHaveBeenCalled();
});

it("counts tasks for a person mentioned in an earlier Jira lookup, not a task query", async () => {
  const followUp = {
    ...input, rootMessage: "Найди Ивашкина в Jira", message: "Сколько задач на нём?", action: "COUNT" as const,
    classification: { intent: "ASSIGNED_PERSON", name: "Ивашкина", operation: "COUNT" },
  };
  expect(await answerDevMmThread(followUp)).toEqual({
    state: "ANSWER", text: "Иван Ивашкин: задач среди связанных с AWP — 1.",
  });
  expect(readDevMmLiveAssignees).toHaveBeenCalledTimes(2);
  expect(await answerDevMmThread({ ...followUp, classification: { ...followUp.classification, name: "Петрова" } }))
    .toMatchObject({ text: expect.stringContaining("Уточните") });
});

it("asks to choose instead of guessing a person or task", async () => {
  vi.mocked(readDevMmLiveAssignees).mockResolvedValueOnce({ state: "OK", assignees: [assignee, { ...assignee, login: "petr", displayName: "Пётр Ивашкин", tasks: [{ ...task, binding_id: "other" }] }] });
  expect(await answerDevMmThread(input)).toMatchObject({ text: expect.stringContaining("Уточните исполнителя") });
  vi.mocked(readDevMmLiveAssignees).mockResolvedValue({ state: "OK", assignees: [{ ...assignee, tasks: [task, { ...task, binding_id: "other", external_key: "QA-2" }] }] });
  expect(await answerDevMmThread(input)).toMatchObject({ text: expect.stringContaining("Укажите номер") });
  expect(readTask).not.toHaveBeenCalled();
  readTask.mockResolvedValueOnce({ key: "QA-2", title: "Другая задача", status: "NEW", description: "Текст", assignee: "Иван" });
  expect(await answerDevMmThread({ ...input, message: "Описание QA-2" })).toEqual({ state: "ANSWER", text: "QA-2 — Другая задача. Описание: Текст." });
});

it("uses only the previously selected person after rechecking their current Jira identity", async () => {
  const other = { ...assignee, login: "petr", displayName: "Пётр Ивашкин", tasks: [{ ...task, binding_id: "other" }] };
  vi.mocked(readDevMmLiveAssignees).mockResolvedValue({ state: "OK", assignees: [assignee, other] });
  const selectedChoice = { bindingId: "other", connectionId: "connection", loginDigest: devMmDialogueLoginDigest("connection", "petr") };
  expect(await answerDevMmThread({ ...input, action: "COUNT", selectedChoice })).toMatchObject({ text: expect.stringContaining("Пётр Ивашкин") });
  expect(await answerDevMmThread({ ...input, selectedChoice })).toMatchObject({ text: expect.stringContaining("QA-1") });
  expect(await answerDevMmThread({ ...input, action: "COUNT", selectedChoice, classification: "UNKNOWN" })).toMatchObject({ text: expect.stringContaining("Пётр Ивашкин") });
  expect(await answerDevMmThread({ ...input, selectedChoice: { ...selectedChoice, loginDigest: devMmDialogueLoginDigest("connection", "ivan") } })).toMatchObject({ text: expect.stringContaining("Уточните") });
});

it("never selects an unrelated key or a model-invented name", async () => {
  expect(await answerDevMmThread({ ...input, message: "Описание QA-99" })).toMatchObject({ text: expect.stringContaining("Не нашёл эту задачу") });
  expect(await answerDevMmThread({ ...input, classification: { intent: "ASSIGNED_PERSON", name: "Другой", operation: "COUNT" } })).toMatchObject({ text: expect.stringContaining("Уточните") });
  expect(readTask).not.toHaveBeenCalled();
});

it("uses a validated earlier task key only when it still belongs to the selected person", async () => {
  vi.mocked(readDevMmLiveAssignees).mockResolvedValue({ state: "OK", assignees: [{ ...assignee, tasks: [task, { ...task, binding_id: "other", external_key: "QA-2" }] }] });
  expect(await answerDevMmThread({ ...input, action: "STATUS", message: "а какой статус?", contextTaskKey: "QA-1" })).toMatchObject({ text: expect.stringContaining("QA-1") });
  expect(await answerDevMmThread({ ...input, action: "STATUS", message: "а какой статус?", contextTaskKey: "QA-9" })).toMatchObject({ text: expect.stringContaining("Не нашёл эту задачу") });
});

it("denies access changes and does not use changed task data", async () => {
  vi.mocked(readDevMmLiveAssignees).mockResolvedValueOnce({ state: "OK", assignees: [assignee] }).mockResolvedValueOnce({ state: "DENIED" });
  expect(await answerDevMmThread(input)).toEqual({ state: "DENIED" });
  vi.mocked(readDevMmLiveAssignees).mockResolvedValueOnce({ state: "OK", assignees: [assignee] }).mockResolvedValueOnce({ state: "OK", assignees: [] });
  expect(await answerDevMmThread(input)).toMatchObject({ text: expect.stringContaining("изменились") });
});
