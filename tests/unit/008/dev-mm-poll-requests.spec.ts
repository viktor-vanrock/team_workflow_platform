import { expect, it, vi } from "vitest";

import { currentDevMmPollReadAuthority } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts";
import {
  answerDevMmPollRequest,
  devMmClassifiedIntent,
  parseDevMmPollRequest,
  resolveDevMmAssigneeTarget,
} from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-requests.ts";

vi.mock(
  "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts",
  () => ({
    currentDevMmPollReadAuthority: vi.fn(),
  }),
);

it("checks task classification and binding before resolving a Jira assignee", async () => {
  const authority = vi.mocked(currentDevMmPollReadAuthority);
  authority.mockReset().mockResolvedValue({ state: "ALLOWED", principalId: "principal" });
  const manager = {
    query: vi
      .fn()
      .mockResolvedValue([
        {
          classification_key: "INTERNAL",
          binding_id: "binding",
          connection_header_id: "connection",
          external_entity_id: "42",
        },
      ]),
  };
  expect(await resolveDevMmAssigneeTarget(manager as never, {}, "user", "QA-123")).toMatchObject({
    state: "ALLOWED",
    external_entity_id: "42",
  });
  expect(manager.query.mock.calls[0]![0]).toContain(
    "w.classification_key IN ('PUBLIC','INTERNAL')",
  );
  expect(authority).toHaveBeenLastCalledWith(manager, {}, "user", ["INTERNAL"]);
  authority.mockResolvedValueOnce({ state: "DENIED" });
  manager.query.mockClear();
  expect(await resolveDevMmAssigneeTarget(manager as never, {}, "user", "QA-123")).toEqual({
    state: "DENIED",
  });
  expect(manager.query).not.toHaveBeenCalled();
});

it("recognizes bounded read-only requests without extracting an assignee", () => {
  expect(parseDevMmPollRequest("@awp-bot мои запросы")).toEqual({ kind: "MINE" });
  expect(parseDevMmPollRequest("@awp-bot статус запроса QA-123")).toEqual({
    kind: "STATUS",
    key: "QA-123",
  });
  expect(parseDevMmPollRequest("@awp-bot сколько задач на Алисе?")).toEqual({ kind: "ASSIGNEE" });
  expect(parseDevMmPollRequest("@awp-bot есть ли исполнитель у QA-123?")).toEqual({
    kind: "TASK_ASSIGNEE",
    key: "QA-123",
  });
  expect(devMmClassifiedIntent("кто работает над QA-123?", "ASSIGNEE")).toEqual({
    kind: "TASK_ASSIGNEE",
    key: "QA-123",
  });
  expect(devMmClassifiedIntent("QA-123 или QA-124", "ASSIGNEE")).toEqual({ kind: "ASSIGNEE" });
  expect(parseDevMmPollRequest("@awp-bot создать задачу")).toEqual({ kind: "UNKNOWN" });
  expect(parseDevMmPollRequest("статус QA-1; DROP TABLE work_items")).toEqual({ kind: "UNKNOWN" });
  expect(parseDevMmPollRequest("x".repeat(65_537))).toEqual({ kind: "UNKNOWN" });
});

it("accepts only bounded model intents and extracts an unambiguous status key locally", () => {
  expect(devMmClassifiedIntent("покажи мои обращения", "MINE")).toEqual({ kind: "MINE" });
  expect(devMmClassifiedIntent("какой статус QA-123?", "STATUS")).toEqual({
    kind: "STATUS",
    key: "QA-123",
  });
  expect(devMmClassifiedIntent("QA-123 или QA-124", "STATUS")).toEqual({ kind: "UNKNOWN" });
  expect(devMmClassifiedIntent("статус неизвестен", "STATUS")).toEqual({ kind: "UNKNOWN" });
  expect(devMmClassifiedIntent("покажи", { intent: "MINE", extra: true })).toEqual({
    kind: "UNKNOWN",
  });
});

it("accepts only validated search actions and does not broaden personal or assignee searches", () => {
  const action = { intent: "SEARCH_TASKS", scope: "PROJECT", statuses: ["NEW", "IN_PROGRESS"] };
  expect(devMmClassifiedIntent("покажи новые и в работе", action)).toEqual({
    kind: "SEARCH_TASKS",
    scope: "PROJECT",
    statuses: ["NEW", "IN_PROGRESS"],
  });
  expect(devMmClassifiedIntent("мои новые задачи", action)).toEqual({ kind: "UNKNOWN" });
  expect(devMmClassifiedIntent("задачи назначенные Алисе", action)).toEqual({ kind: "UNKNOWN" });
  expect(devMmClassifiedIntent("задачи", { ...action, statuses: ["NEW", "DROP TABLE"] })).toEqual({
    kind: "UNKNOWN",
  });
  expect(devMmClassifiedIntent("задачи", { ...action, projectId: "other" })).toEqual({
    kind: "UNKNOWN",
  });
});

it.each(["PROJECT", "MINE"] as const)(
  "searches %s tasks with bounded statuses and rechecks rights",
  async (scope) => {
    const authority = vi.mocked(currentDevMmPollReadAuthority);
    authority.mockReset().mockResolvedValue({ state: "ALLOWED", principalId: "principal" });
    const manager = {
      query: vi.fn().mockResolvedValue([
        {
          id: "id",
          external_key: "QA-1",
          title: "Задача",
          normalized_status: "NEW",
          state: "NEW",
          classification_key: "INTERNAL",
        },
      ]),
    };
    const result = await answerDevMmPollRequest(
      manager as never,
      {},
      "user",
      "задачи",
      { kind: "SEARCH_TASKS", scope, statuses: ["NEW", "IN_PROGRESS"] },
      "principal",
    );
    expect(result.text).toContain("QA-1 — Задача: NEW");
    expect(manager.query.mock.calls[0]![0]).toContain(
      "COALESCE(w.normalized_status,w.state)=ANY($3::text[])",
    );
    expect(manager.query.mock.calls[0]![1]).toEqual(
      expect.arrayContaining([["NEW", "IN_PROGRESS"]]),
    );
    if (scope === "MINE") expect(manager.query.mock.calls[0]![0]).toContain("w.created_by=$4");
    else expect(manager.query.mock.calls[0]![0]).not.toContain("w.created_by=$4");
    expect(authority).toHaveBeenCalledTimes(2);
  },
);

it("does not return task search results if access is revoked", async () => {
  const authority = vi.mocked(currentDevMmPollReadAuthority);
  authority
    .mockReset()
    .mockResolvedValueOnce({ state: "ALLOWED", principalId: "principal" })
    .mockResolvedValueOnce({ state: "DENIED" });
  const manager = { query: vi.fn().mockResolvedValue([{ classification_key: "INTERNAL" }]) };
  expect(
    await answerDevMmPollRequest(
      manager as never,
      {},
      "user",
      "задачи",
      { kind: "SEARCH_TASKS", scope: "PROJECT", statuses: ["NEW"] },
      "principal",
    ),
  ).toEqual({ state: "DENIED" });
});

it("denies a changed binding after classification", async () => {
  vi.mocked(currentDevMmPollReadAuthority)
    .mockReset()
    .mockResolvedValue({ state: "ALLOWED", principalId: "different" });
  const manager = { query: vi.fn() };
  expect(
    await answerDevMmPollRequest(
      manager as never,
      {},
      "user",
      "мои запросы",
      { kind: "MINE" },
      "original",
    ),
  ).toEqual({ state: "DENIED" });
  expect(manager.query).not.toHaveBeenCalled();
});

it.each(["@awp-bot мои запросы", "@awp-bot статус QA-123"])(
  "returns the task status without a notice: %s",
  async (message) => {
    const authority = vi.mocked(currentDevMmPollReadAuthority);
    authority.mockReset().mockResolvedValue({ state: "ALLOWED", principalId: "principal" });
    const manager = {
      query: vi.fn().mockResolvedValue([
        {
          id: "id",
          external_key: "QA-123",
          normalized_status: "NEW",
          state: "NEW",
          classification_key: "INTERNAL",
        },
      ]),
    };
    expect(await answerDevMmPollRequest(manager as never, {}, "user", message)).toEqual({
      state: "ANSWER",
      text: "QA-123: NEW",
    });
    expect(authority).toHaveBeenCalledTimes(2);
  },
);

it("does not return data if access is revoked before the answer", async () => {
  vi.mocked(currentDevMmPollReadAuthority)
    .mockReset()
    .mockResolvedValueOnce({ state: "ALLOWED", principalId: "principal" })
    .mockResolvedValueOnce({ state: "DENIED" });
  const manager = { query: vi.fn().mockResolvedValue([{ classification_key: "INTERNAL" }]) };
  expect(
    await answerDevMmPollRequest(manager as never, {}, "user", "@awp-bot мои запросы"),
  ).toEqual({ state: "DENIED" });
});

it("includes bounded plain-text titles without mentions or formatting", async () => {
  vi.mocked(currentDevMmPollReadAuthority)
    .mockReset()
    .mockResolvedValue({ state: "ALLOWED", principalId: "principal" });
  const manager = {
    query: vi.fn().mockResolvedValue([
      {
        id: "id",
        external_key: "QA-123",
        title: "Задача\n@all **важно** <https://example.com> " + "x".repeat(200),
        normalized_status: "NEW",
        state: "NEW",
        classification_key: "INTERNAL",
      },
    ]),
  };
  const result = await answerDevMmPollRequest(manager as never, {}, "user", "мои запросы");
  expect(result.text).toBe(
    `QA-123 — ${("Задача all важно https://example.com " + "x".repeat(200)).slice(0, 120)}: NEW`,
  );
  expect(manager.query.mock.calls[0]![0]).toContain("w.title");
});
