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
    query: vi.fn().mockResolvedValue([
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

it("recognizes assigned tasks without assuming a name is a Jira identity", () => {
  expect(
    devMmClassifiedIntent("@awp-bot сколько задач на avivashkin?", {
      intent: "ASSIGNED_LOGIN",
      login: "avivashkin",
      operation: "COUNT",
    }),
  ).toEqual({ kind: "ASSIGNED_TASKS", target: "JIRA_LOGIN", login: "avivashkin", count: true });
  expect(
    devMmClassifiedIntent("@awp-bot сколько задач на avivashkin2?", {
      intent: "ASSIGNED_LOGIN",
      login: "avivashkin",
      operation: "COUNT",
    }),
  ).toEqual({ kind: "UNKNOWN" });
  expect(
    devMmClassifiedIntent("есть ли на мне задачи?", {
      intent: "ASSIGNED_SELF",
      operation: "COUNT",
    }),
  ).toEqual({
    kind: "ASSIGNED_TASKS",
    target: "SELF",
    count: true,
  });
  expect(parseDevMmPollRequest("@awp-bot какие задачи назначены мне?")).toEqual({
    kind: "ASSIGNED_TASKS",
    target: "SELF",
    count: false,
  });
  expect(parseDevMmPollRequest("сколько задач у меня?")).toEqual({
    kind: "ASSIGNED_TASKS",
    target: "SELF",
    count: true,
  });
  expect(parseDevMmPollRequest("покажи задачи исполнителя jira:ivan.petrov")).toEqual({
    kind: "ASSIGNED_TASKS",
    target: "JIRA_LOGIN",
    login: "ivan.petrov",
    count: false,
  });
  expect(parseDevMmPollRequest("сколько задач у Ивана?")).toEqual({ kind: "ASSIGNEE" });
  expect(parseDevMmPollRequest("какие задачи назначены мне и в работе?").kind).not.toBe(
    "ASSIGNED_TASKS",
  );
  expect(devMmClassifiedIntent("мои назначенные задачи", "MINE")).toEqual({ kind: "ASSIGNEE" });
  expect(
    devMmClassifiedIntent("задачи Ивана", {
      intent: "ASSIGNED_PERSON",
      name: "Ивана",
      operation: "LIST",
    }),
  ).toEqual({ kind: "ASSIGNEE" });
});

it("lists only linked AWP tasks for the explicitly specified Jira login", async () => {
  const authority = vi.mocked(currentDevMmPollReadAuthority);
  authority.mockReset().mockResolvedValue({ state: "ALLOWED", principalId: "principal" });
  const manager = {
    query: vi
      .fn()
      .mockResolvedValueOnce([
        { connection_header_id: "connection", classifications: ["INTERNAL"] },
      ])
      .mockResolvedValueOnce([
        {
          id: "id",
          external_key: "QA-1",
          title: "Задача",
          normalized_status: "NEW",
          state: "NEW",
          classification_key: "INTERNAL",
          total: "1",
        },
      ]),
  };
  const answer = await answerDevMmPollRequest(
    manager as never,
    {},
    "user",
    "задачи",
    { kind: "ASSIGNED_TASKS", target: "JIRA_LOGIN", login: "ivan", count: false },
    undefined,
    true,
  );
  expect(answer.text).toContain("QA-1 — Задача: NEW");
  expect(answer.text).not.toContain("неполными или устаревшими");
  expect(answer.listFacts).toEqual({
    lines: ["QA-1 — Задача: NEW"],
    hasMore: false,
    scope: "ASSIGNED",
  });
  expect(answer.listSnapshot).toBeDefined();
  expect(manager.query.mock.calls[1]![1]).toEqual(expect.arrayContaining(["ivan", "connection"]));
  expect(manager.query.mock.calls[1]![0]).toContain(
    "p.authority_snapshot->'assignee'->>'externalPrincipalId'=$3",
  );
  expect(authority).toHaveBeenCalledTimes(3);
});

it("does not combine identical Jira logins from different connections", async () => {
  vi.mocked(currentDevMmPollReadAuthority)
    .mockReset()
    .mockResolvedValue({ state: "ALLOWED", principalId: "principal" });
  const manager = {
    query: vi.fn().mockResolvedValue([
      { connection_header_id: "first", classifications: ["INTERNAL"] },
      { connection_header_id: "second", classifications: ["INTERNAL"] },
    ]),
  };
  const result = await answerDevMmPollRequest(manager as never, {}, "user", "задачи", {
    kind: "ASSIGNED_TASKS",
    target: "JIRA_LOGIN",
    login: "ivan",
    count: true,
  });
  expect(result.text).toContain("нескольких подключениях");
  expect(manager.query).toHaveBeenCalledOnce();
});

it("rechecks access before disclosing whether a Jira login matches", async () => {
  vi.mocked(currentDevMmPollReadAuthority)
    .mockReset()
    .mockResolvedValueOnce({ state: "ALLOWED", principalId: "principal" })
    .mockResolvedValueOnce({ state: "DENIED" });
  const manager = {
    query: vi
      .fn()
      .mockResolvedValue([{ connection_header_id: "connection", classifications: ["INTERNAL"] }]),
  };
  expect(
    await answerDevMmPollRequest(manager as never, {}, "user", "задачи", {
      kind: "ASSIGNED_TASKS",
      target: "JIRA_LOGIN",
      login: "ivan",
      count: true,
    }),
  ).toEqual({ state: "DENIED" });
  expect(manager.query).toHaveBeenCalledOnce();
});

it("requires an unambiguous verified Jira binding for assigned-to-me requests", async () => {
  vi.mocked(currentDevMmPollReadAuthority)
    .mockReset()
    .mockResolvedValue({ state: "ALLOWED", principalId: "principal" });
  const manager = { query: vi.fn().mockResolvedValue([]) };
  const answer = await answerDevMmPollRequest(manager as never, {}, "user", "задачи", {
    kind: "ASSIGNED_TASKS",
    target: "SELF",
    count: true,
  });
  expect(answer.text).toContain("нет однозначной подтверждённой привязки");
  expect(manager.query).toHaveBeenCalledTimes(1);
});

it("counts the verified user's linked tasks and denies revoked access", async () => {
  const authority = vi.mocked(currentDevMmPollReadAuthority);
  authority
    .mockReset()
    .mockResolvedValueOnce({ state: "ALLOWED", principalId: "principal" })
    .mockResolvedValueOnce({ state: "ALLOWED", principalId: "principal" });
  const manager = {
    query: vi
      .fn()
      .mockResolvedValueOnce([
        { connection_header_id: "connection", external_principal_id: "ivan" },
      ])
      .mockResolvedValueOnce([{ classification_key: "INTERNAL", total: "12" }]),
  };
  const intent = { kind: "ASSIGNED_TASKS", target: "SELF", count: true } as const;
  const answer = await answerDevMmPollRequest(manager as never, {}, "user", "задачи", intent);
  expect(answer.text).toContain("найдено задач: 12");
  expect(manager.query.mock.calls[1]![1]).toEqual(expect.arrayContaining(["ivan", "connection"]));
  authority
    .mockReset()
    .mockResolvedValueOnce({ state: "ALLOWED", principalId: "principal" })
    .mockResolvedValueOnce({ state: "DENIED" });
  manager.query
    .mockReset()
    .mockResolvedValueOnce([{ connection_header_id: "connection", external_principal_id: "ivan" }])
    .mockResolvedValueOnce([{ classification_key: "INTERNAL", total: "1" }]);
  expect(await answerDevMmPollRequest(manager as never, {}, "user", "задачи", intent)).toEqual({
    state: "DENIED",
  });
});

it("scopes a chosen verified Jira binding to its exact connection", async () => {
  const bindingId = "00000000-0000-4000-8000-000000000001";
  vi.mocked(currentDevMmPollReadAuthority)
    .mockReset()
    .mockResolvedValue({ state: "ALLOWED", principalId: "principal" });
  const manager = {
    query: vi
      .fn()
      .mockResolvedValueOnce([{ connection_header_id: "jira-one", external_principal_id: "ivan" }])
      .mockResolvedValueOnce([{ classification_key: "INTERNAL", total: "2" }]),
  };
  const intent = {
    kind: "ASSIGNED_TASKS",
    target: "JIRA_BINDING",
    bindingId,
    count: true,
  } as const;
  expect(
    (await answerDevMmPollRequest(manager as never, {}, "user", "задачи", intent)).text,
  ).toContain("найдено задач: 2");
  expect(manager.query.mock.calls[0]![0]).toContain("e.state='VERIFIED'");
  expect(manager.query.mock.calls[0]![0]).toContain("e.revoked_at IS NULL");
  expect(manager.query.mock.calls[1]![1]).toEqual(expect.arrayContaining(["ivan", "jira-one"]));
  manager.query.mockReset().mockResolvedValueOnce([]);
  expect(await answerDevMmPollRequest(manager as never, {}, "user", "задачи", intent)).toEqual({
    state: "DENIED",
  });
});

it("checks classifications of all counted tasks, not only the returned page", async () => {
  const authority = vi.mocked(currentDevMmPollReadAuthority);
  authority
    .mockReset()
    .mockResolvedValueOnce({ state: "ALLOWED", principalId: "principal" })
    .mockResolvedValueOnce({ state: "DENIED" });
  const manager = {
    query: vi
      .fn()
      .mockResolvedValueOnce([{ connection_header_id: "jira", external_principal_id: "ivan" }])
      .mockResolvedValueOnce([
        { classification_key: "PUBLIC", total: "12", has_public: true, has_internal: true },
      ]),
  };
  expect(
    await answerDevMmPollRequest(manager as never, {}, "user", "задачи", {
      kind: "ASSIGNED_TASKS",
      target: "SELF",
      count: true,
    }),
  ).toEqual({ state: "DENIED" });
  expect(authority).toHaveBeenLastCalledWith(manager, {}, "user", ["PUBLIC", "INTERNAL"]);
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

it("uses the Hermes search action without overriding it by keywords in dev mode", () => {
  const action = { intent: "SEARCH_TASKS", scope: "PROJECT", statuses: ["NEW"] };
  expect(devMmClassifiedIntent("назначенные задачи", action, false)).toEqual({
    kind: "SEARCH_TASKS", scope: "PROJECT", statuses: ["NEW"],
  });
  expect(devMmClassifiedIntent("мои задачи", "MINE", false)).toEqual({ kind: "MINE" });
});

it.each(["UNKNOWN", "ASSIGNEE", "MINE", "GENERAL"])(
  "handles the reported unfiltered list questions after classification %s",
  (classification) => {
    for (const message of [
      "@awp-bot какие сейчас есть запросы",
      "@awp-bot какие сейчас есть задачи?",
    ])
      expect(devMmClassifiedIntent(message, classification)).toEqual({
        kind: "LIST_TASKS",
        scope: "PROJECT",
      });
    expect(devMmClassifiedIntent("какие сейчас есть задачи у Алисы", classification).kind).not.toBe(
      "LIST_TASKS",
    );
  },
);

it.each(["PROJECT", "MINE"] as const)(
  "lists %s tasks with project and access checks",
  async (scope) => {
    const authority = vi.mocked(currentDevMmPollReadAuthority);
    authority.mockReset().mockResolvedValue({ state: "ALLOWED", principalId: "principal" });
    const manager = {
      query: vi.fn().mockResolvedValue([
        {
          id: "id",
          external_key: "QA-1",
          title: "Тест",
          normalized_status: "NEW",
          state: "NEW",
          classification_key: "INTERNAL",
        },
      ]),
    };
    const result = await answerDevMmPollRequest(manager as never, {}, "user", "какие задачи?", {
      kind: "LIST_TASKS",
      scope,
    });
    expect(result.text).toContain("QA-1 — Тест: NEW");
    expect(manager.query.mock.calls[0]![0]).toContain(
      "w.classification_key IN ('PUBLIC','INTERNAL')",
    );
    expect(manager.query.mock.calls[0]![1]).toHaveLength(scope === "MINE" ? 3 : 2);
    expect(authority).toHaveBeenCalledTimes(2);
  },
);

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
