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

it("matches first name, surname and patronymic in any order and supported cases", () => {
  const person = { ...assignee, displayName: "Ивашкин Александр Владимирович" };
  for (const name of ["Александр", "Владимирович", "Александр Ивашкин", "Ивашкин Александр Владимирович", "Александра Владимировича Ивашкина"]) {
    expect(formatDevMmLiveAssigneeAnswer({ ...input, message: `Сколько задач на ${name}?`, name, assignees: [person] })).toMatchObject({
      state: "ANSWER", text: expect.stringContaining(person.displayName),
    });
  }
});

it("requires every requested name component and clarifies ambiguous matches", () => {
  const person = { ...assignee, displayName: "Ивашкин Александр Владимирович" };
  const other = { ...person, login: "other", displayName: "Ивашкин Александр Сергеевич", tasks: [{ ...task, binding_id: "second" }] };
  expect(formatDevMmLiveAssigneeAnswer({ ...input, message: "Задачи Александр Ивашкин", name: "Александр Ивашкин", assignees: [person, other] })).toMatchObject({ state: "OPTIONS", candidates: [{ login: "ivashkin" }, { login: "other" }] });
  expect(formatDevMmLiveAssigneeAnswer({ ...input, message: "Задачи Александр Александр", name: "Александр Александр", assignees: [person] })).toMatchObject({ state: "NOT_FOUND" });
  expect(formatDevMmLiveAssigneeAnswer({ ...input, message: "Задачи Александр Сергеевич", name: "Александр Владимирович", assignees: [person] })).toEqual({ state: "INVALID" });
});

it("matches name prefixes and clarifies when several people match", () => {
  const person = { ...assignee, displayName: "Ивашкин Александр Владимирович" };
  const other = { ...person, login: "other", displayName: "Ивашкин Пётр Сергеевич", tasks: [{ ...task, binding_id: "second" }] };
  const partial = { ...input, message: "Какие задачи у Ивашки?", name: "Ивашки" };
  expect(formatDevMmLiveAssigneeAnswer({ ...partial, assignees: [person] })).toMatchObject({ state: "ANSWER" });
  expect(formatDevMmLiveAssigneeAnswer({ ...partial, assignees: [person, other] })).toMatchObject({
    state: "OPTIONS", candidates: [{ login: "ivashkin" }, { login: "other" }],
  });
  expect(formatDevMmLiveAssigneeAnswer({ ...partial, name: "Ив", message: "Задачи у Ив", assignees: [person] })).toMatchObject({ state: "NOT_FOUND" });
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

it("returns only authorized task statuses and respects the page limit", () => {
  const tasks = [task, { ...task, binding_id: "second", external_key: "QA-2", title: "other", status: "BLOCKED" }];
  expect(formatDevMmLiveAssigneeAnswer({ ...input, operation: "STATUSES", assignees: [{ ...assignee, tasks }] }))
    .toEqual({ state: "ANSWER", text: "NEW\nBLOCKED" });
  expect(formatDevMmLiveAssigneeAnswer({ ...input, operation: "STATUSES", assignees: [{ ...assignee, tasks: Array.from({ length: 11 }, () => task) }] }))
    .toMatchObject({ state: "ANSWER", text: expect.stringContaining("Показаны первые 10 задач.") });
});
