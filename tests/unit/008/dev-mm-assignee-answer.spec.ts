import { beforeEach, expect, it, vi } from "vitest";

import { answerDevMmNamedAssignee } from "../../../packages/runtime-composition/src/mattermost/dev-mm-assignee-answer.ts";
import {
  hasDevMmCompleteAssigneeCoverage,
  readDevMmAssigneeCandidates,
} from "../../../packages/runtime-composition/src/mattermost/dev-mm-assignee-candidates.ts";
import { createDevMmClarification } from "../../../packages/runtime-composition/src/mattermost/dev-mm-clarifications.ts";
import { answerDevMmPollRequest } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-requests.ts";

vi.mock(
  "../../../packages/runtime-composition/src/mattermost/dev-mm-assignee-candidates.ts",
  async (original) => ({
    ...(await original<
      typeof import("../../../packages/runtime-composition/src/mattermost/dev-mm-assignee-candidates.ts")
    >()),
    readDevMmAssigneeCandidates: vi.fn(),
    hasDevMmCompleteAssigneeCoverage: vi.fn(),
  }),
);
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-poll-requests.ts", () => ({
  answerDevMmPollRequest: vi.fn(),
}));
vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-clarifications.ts", () => ({
  createDevMmClarification: vi.fn(),
}));

const candidate = {
  bindingId: "00000000-0000-4000-8000-000000000001",
  login: "ivan",
  displayName: "Иван Петров",
};
const result = { state: "OK" as const, principalId: "principal", candidates: [candidate] };
const source = { transaction: async (fn: (manager: object) => Promise<unknown>) => await fn({}) };
const input = {
  source: source as never,
  env: {},
  authorId: "a".repeat(26),
  principalId: "principal",
  message: "Сколько задач у Иван Петров?",
  classification: { intent: "ASSIGNED_PERSON", name: "Иван Петров", operation: "COUNT" },
  readIdentity: vi.fn(),
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(readDevMmAssigneeCandidates).mockResolvedValue(result);
  vi.mocked(hasDevMmCompleteAssigneeCoverage).mockResolvedValue(false);
  vi.mocked(answerDevMmPollRequest).mockResolvedValue({ state: "ANSWER", text: "Найдено: 3" });
});

it("answers for a uniquely matched inflected surname only with complete coverage", async () => {
  vi.mocked(readDevMmAssigneeCandidates).mockResolvedValue({
    ...result,
    candidates: [{ ...candidate, displayName: "Алексей Ивашкин" }],
  });
  vi.mocked(hasDevMmCompleteAssigneeCoverage).mockResolvedValue(true);
  expect(
    await answerDevMmNamedAssignee({
      ...input,
      message: "Сколько задач на Ивашкине?",
      classification: { ...input.classification, name: "Ивашкине" },
    }),
  ).toEqual({ state: "ANSWER", text: "По подтверждённой привязке Jira ivan: Найдено: 3" });
  expect(hasDevMmCompleteAssigneeCoverage).toHaveBeenCalledTimes(2);
});

it("answers only for a uniquely matched full name and rechecks the result", async () => {
  expect(await answerDevMmNamedAssignee(input)).toEqual({
    state: "ANSWER",
    text: "По подтверждённой привязке Jira ivan: Найдено: 3",
  });
  expect(readDevMmAssigneeCandidates).toHaveBeenCalledTimes(2);
  expect(answerDevMmPollRequest).toHaveBeenCalledTimes(2);
  expect(vi.mocked(answerDevMmPollRequest).mock.calls[0]![4]).toEqual({
    kind: "ASSIGNED_TASKS",
    target: "JIRA_BINDING",
    bindingId: candidate.bindingId,
    count: true,
  });
});

it("does not guess a person from a first name, an invented name, or duplicate names", async () => {
  for (const value of [
    {
      ...input,
      message: "Сколько задач у Иван?",
      classification: { ...input.classification, name: "Иван" },
    },
    { ...input, message: "Сколько задач у Пётр?" },
  ]) {
    expect((await answerDevMmNamedAssignee(value))?.state).toBe("ANSWER");
  }
  vi.mocked(readDevMmAssigneeCandidates).mockResolvedValue({
    ...result,
    candidates: [candidate, { ...candidate, bindingId: "00000000-0000-4000-8000-000000000002" }],
  });
  expect((await answerDevMmNamedAssignee(input))?.state).toBe("ANSWER");
  expect(answerDevMmPollRequest).not.toHaveBeenCalled();
});

it("does not return task data after identities, access or results change", async () => {
  vi.mocked(readDevMmAssigneeCandidates)
    .mockResolvedValueOnce(result)
    .mockResolvedValueOnce({ state: "DENIED" });
  expect(await answerDevMmNamedAssignee(input)).toEqual({ state: "DENIED" });
  vi.mocked(readDevMmAssigneeCandidates).mockResolvedValue(result);
  vi.mocked(answerDevMmPollRequest)
    .mockResolvedValueOnce({ state: "ANSWER", text: "Найдено: 3" })
    .mockResolvedValueOnce({ state: "ANSWER", text: "Найдено: 4" });
  expect(await answerDevMmNamedAssignee(input)).toEqual({ state: "DENIED" });
});

it("suggests both possible people for an inflected name but never selects one", async () => {
  vi.mocked(readDevMmAssigneeCandidates).mockResolvedValue({
    ...result,
    candidates: [
      candidate,
      {
        ...candidate,
        bindingId: "00000000-0000-4000-8000-000000000002",
        login: "ivan2",
        displayName: "Иван Сидоров",
      },
    ],
  });
  const response = await answerDevMmNamedAssignee({
    ...input,
    message: "Сколько задач у Ивана?",
    classification: { ...input.classification, name: "Ивана" },
  });
  expect(response?.state).toBe("ANSWER");
  if (response?.state === "ANSWER") {
    expect(response.text).toContain("Иван Петров (jira:ivan)");
    expect(response.text).toContain("Иван Сидоров (jira:ivan2)");
    expect(response.text).not.toContain("Список может быть неполным");
  }
  expect(answerDevMmPollRequest).not.toHaveBeenCalled();
});

it("creates a private numbered clarification for several candidates", async () => {
  const second = {
    ...candidate,
    bindingId: "00000000-0000-4000-8000-000000000002",
    login: "ivan2",
    displayName: "Иван Сидоров",
  };
  vi.mocked(readDevMmAssigneeCandidates).mockResolvedValue({
    ...result,
    candidates: [candidate, second],
  });
  vi.mocked(createDevMmClarification).mockResolvedValue("clarification");
  const response = await answerDevMmNamedAssignee({
    ...input,
    postId: "b".repeat(26),
    message: "Сколько задач у Ивана?",
    classification: { ...input.classification, name: "Ивана" },
  });
  expect(response).toMatchObject({
    state: "ANSWER",
    clarification: { id: "clarification", principalId: input.principalId },
  });
  if (response?.state === "ANSWER") {
    expect(response.text).toContain("1. Иван Петров");
    expect(response.text).toContain("2. Иван Сидоров");
    expect(response.text).toContain("в ветке этого сообщения цифрой");
  }
  expect(createDevMmClarification).toHaveBeenCalledWith(
    expect.anything(),
    input.env,
    expect.objectContaining({ candidateBindingIds: [candidate.bindingId, second.bindingId] }),
  );
});

it("rejects an invalid model action or operation inconsistent with the question", async () => {
  expect(
    await answerDevMmNamedAssignee({
      ...input,
      classification: { ...input.classification, operation: "LIST" },
    }),
  ).toBeNull();
  expect(
    await answerDevMmNamedAssignee({
      ...input,
      classification: { ...input.classification, name: "Иван.*" },
    }),
  ).toBeNull();
  expect(readDevMmAssigneeCandidates).not.toHaveBeenCalled();
});
