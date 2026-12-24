import { beforeEach, expect, it, vi } from "vitest";

import { answerDevMmLiveNamedAssignee, parseDevMmNamedExistenceQuestion, parseDevMmStandaloneNamedTasks } from "../../../packages/runtime-composition/src/mattermost/dev-mm-live-assignee-flow.ts";
import { readDevMmLiveAssignees } from "../../../packages/runtime-composition/src/mattermost/dev-mm-live-assignees.ts";
import { createDevMmLiveClarification } from "../../../packages/runtime-composition/src/mattermost/dev-mm-live-clarifications.ts";

vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-live-assignees.ts", () => ({ readDevMmLiveAssignees: vi.fn() }));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-live-clarifications.ts", () => ({ createDevMmLiveClarification: vi.fn() }));

const task = { binding_id: "binding", connection_id: "connection", external_entity_id: "1", classification: "INTERNAL", external_key: "QA-1", title: "Задача", status: "NEW" };
const assignee = { connectionId: "connection", login: "ivan", displayName: "Иван Ивашкин", tasks: [task] };
const source = { transaction: async (fn: (manager: object) => Promise<unknown>) => await fn({}) };
const input = {
  source: source as never, env: {}, authorId: "author", principalId: "principal", postId: "post",
  message: "Сколько задач на Ивашкине?", classification: { intent: "ASSIGNED_PERSON", name: "Ивашкине", operation: "COUNT" }, readIdentity: vi.fn(),
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(readDevMmLiveAssignees).mockResolvedValue({ state: "OK", assignees: [assignee] });
});

it("answers a unique inflected surname only after a repeated live read", async () => {
  expect(await answerDevMmLiveNamedAssignee(input)).toEqual({
    state: "ANSWER", text: "Иван Ивашкин: задач среди связанных с AWP — 1.",
  });
  expect(readDevMmLiveAssignees).toHaveBeenCalledTimes(2);
});

it.each(["COUNT", "LIST"] as const)("answers existence questions classified as %s", async (operation) => {
  expect(await answerDevMmLiveNamedAssignee({
    ...input,
    message: "@awp-bot есть задачи на Ивашкин",
    classification: { intent: "ASSIGNED_PERSON", name: "Ивашкин", operation },
  })).toMatchObject({ state: "ANSWER", text: expect.stringContaining("Иван Ивашкин") });
});

it("recognizes only an unfiltered explicit existence question for fallback", () => {
  expect(parseDevMmNamedExistenceQuestion("@awp-bot есть задачи на Ивашкин?")).toEqual({
    intent: "ASSIGNED_PERSON", name: "Ивашкин", operation: "COUNT",
  });
  expect(parseDevMmNamedExistenceQuestion("@awp-bot есть задачи на Ивашкин в работе?")).toBeUndefined();
  expect(parseDevMmNamedExistenceQuestion("@awp-bot есть задачи на QA-123?")).toBeUndefined();
  expect(parseDevMmNamedExistenceQuestion("@awp-bot есть задачи на Ивашкин Александр Владимирович?")).toEqual({
    intent: "ASSIGNED_PERSON", name: "Ивашкин Александр Владимирович", operation: "COUNT",
  });
});

it("does not fall back to a person search for an ambiguous or filtered question", () => {
  expect(parseDevMmStandaloneNamedTasks("@awp-bot Сколько задач есть у Ивашкина?")).toEqual({
    intent: "ASSIGNED_PERSON", name: "Ивашкина", operation: "COUNT",
  });
  expect(parseDevMmStandaloneNamedTasks("@awp-bot Какие задачи у Ивашкина в работе?")).toBeUndefined();
  expect(parseDevMmStandaloneNamedTasks("@awp-bot Какие задачи у него?")).toBeUndefined();
});

it("does not accept a list for an explicit count question or invent a count for a list", async () => {
  expect(await answerDevMmLiveNamedAssignee({
    ...input, classification: { intent: "ASSIGNED_PERSON", name: "Ивашкине", operation: "LIST" },
  })).toBeNull();
  expect(await answerDevMmLiveNamedAssignee({
    ...input, message: "Покажи задачи на Ивашкине", classification: { intent: "ASSIGNED_PERSON", name: "Ивашкине", operation: "COUNT" },
  })).toBeNull();
  expect(readDevMmLiveAssignees).not.toHaveBeenCalled();
});

it("finds a bare Jira login among live assignees", async () => {
  expect(await answerDevMmLiveNamedAssignee({ ...input, message: "Сколько задач на ivan?", classification: { intent: "ASSIGNED_LOGIN", login: "ivan", operation: "COUNT" } })).toEqual({
    state: "ANSWER", text: "Иван Ивашкин: задач среди связанных с AWP — 1.",
  });
});

it("reports no tasks for an absent login without inventing a person", async () => {
  expect(await answerDevMmLiveNamedAssignee({ ...input, message: "Сколько задач на unknown?", classification: { intent: "ASSIGNED_LOGIN", login: "unknown", operation: "COUNT" } })).toEqual({
    state: "ANSWER", text: "Не нашёл задач на unknown среди задач AWP.",
  });
});

it("never turns a changed or unavailable scan into a negative answer", async () => {
  vi.mocked(readDevMmLiveAssignees).mockResolvedValueOnce({ state: "OK", assignees: [] }).mockResolvedValueOnce({ state: "UNAVAILABLE" });
  expect(await answerDevMmLiveNamedAssignee(input)).toEqual({ state: "ANSWER", text: "Данные исполнителей изменились или недоступны. Попробуйте позже." });
  vi.mocked(readDevMmLiveAssignees).mockResolvedValue({ state: "DENIED" });
  expect(await answerDevMmLiveNamedAssignee(input)).toEqual({ state: "DENIED" });
});

it("creates a numbered clarification when several people match", async () => {
  vi.mocked(readDevMmLiveAssignees).mockResolvedValue({ state: "OK", assignees: [assignee, { ...assignee, login: "other", displayName: "Пётр Ивашкин", tasks: [{ ...task, binding_id: "other" }] }] });
  vi.mocked(createDevMmLiveClarification).mockResolvedValue("clarification");
  expect(await answerDevMmLiveNamedAssignee(input)).toMatchObject({
    state: "ANSWER", text: expect.stringContaining("2. Пётр Ивашкин"), clarification: { id: "clarification", principalId: "principal", live: true },
  });
  expect(createDevMmLiveClarification).toHaveBeenCalledOnce();
});
