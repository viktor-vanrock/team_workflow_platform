import { expect, it } from "vitest";

import { formatDevMmLiveAssigneeAnswer } from "../../../packages/runtime-composition/src/mattermost/dev-mm-live-assignee-answer.ts";

const task = {
  binding_id: "first", connection_id: "jira", external_entity_id: "123", classification: "INTERNAL",
  external_key: "QA-1", title: "Задача", status: "NEW",
};
const assignee = { connectionId: "jira", login: "ivashkin", displayName: "Иван Ивашкин", tasks: [task] };
const input = { message: "Сколько задач на Ивашкине?", name: "Ивашкине", operation: "COUNT" as const, assignees: [assignee] };

it("formats a unique inflected surname and does not invent a person", () => {
  expect(formatDevMmLiveAssigneeAnswer(input)).toEqual({
    state: "ANSWER", text: "Иван Ивашкин: задач среди связанных с AWP — 1.",
  });
  expect(formatDevMmLiveAssigneeAnswer({ ...input, assignees: [] })).toEqual({
    state: "NOT_FOUND", text: "Не нашёл задач на Ивашкине среди задач AWP.",
  });
  expect(formatDevMmLiveAssigneeAnswer({ ...input, name: "Петров" })).toEqual({ state: "INVALID" });
});

it("keeps same-surname people separate for a numbered clarification", () => {
  expect(formatDevMmLiveAssigneeAnswer({
    ...input,
    assignees: [assignee, { ...assignee, login: "other", displayName: "Пётр Ивашкин", tasks: [{ ...task, binding_id: "second" }] }],
  })).toMatchObject({
    state: "OPTIONS", candidates: [{ bindingId: "first", login: "ivashkin" }, { bindingId: "second", login: "other" }],
  });
});

it("limits the list and strips formatting characters from task titles", () => {
  expect(formatDevMmLiveAssigneeAnswer({
    ...input, operation: "LIST", assignees: [{ ...assignee, tasks: Array.from({ length: 11 }, () => ({ ...task, title: "@all *тест*" })) }],
  })).toMatchObject({ state: "ANSWER", text: expect.stringContaining("Показаны первые 10 задач.") });
  const answer = formatDevMmLiveAssigneeAnswer({ ...input, operation: "LIST", assignees: [{ ...assignee, tasks: [{ ...task, title: "@all *тест*" }] }] });
  if (answer.state !== "ANSWER") throw new Error("expected answer");
  expect(answer.text).not.toContain("@all");
  expect(answer.text).not.toContain("*");
});
