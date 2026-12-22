import { expect, it, vi } from "vitest";

import { currentDevMmPollReadAuthority } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts";
import {
  answerDevMmPollRequest,
  devMmClassifiedIntent,
  parseDevMmPollRequest,
} from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-requests.ts";

vi.mock(
  "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts",
  () => ({
    currentDevMmPollReadAuthority: vi.fn(),
  }),
);

it("recognizes bounded read-only requests without extracting an assignee", () => {
  expect(parseDevMmPollRequest("@awp-bot мои запросы")).toEqual({ kind: "MINE" });
  expect(parseDevMmPollRequest("@awp-bot статус запроса QA-123")).toEqual({
    kind: "STATUS",
    key: "QA-123",
  });
  expect(parseDevMmPollRequest("@awp-bot сколько задач на Алисе?")).toEqual({ kind: "ASSIGNEE" });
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

it("denies a changed binding after classification", async () => {
  vi.mocked(currentDevMmPollReadAuthority)
    .mockReset()
    .mockResolvedValue({ state: "ALLOWED", principalId: "different" });
  const manager = { query: vi.fn() };
  expect(
    await answerDevMmPollRequest(manager as never, {}, "user", "мои запросы", { kind: "MINE" }, "original"),
  ).toEqual({ state: "DENIED" });
  expect(manager.query).not.toHaveBeenCalled();
});

it.each(["@awp-bot мои запросы", "@awp-bot статус QA-123"])(
  "labels statuses as potentially stale AWP data: %s",
  async (message) => {
    const authority = vi.mocked(currentDevMmPollReadAuthority);
    authority.mockReset().mockResolvedValue({ state: "ALLOWED", principalId: "principal" });
    const manager = {
      query: vi
        .fn()
        .mockResolvedValue([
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
      text: "Статус по данным AWP; может быть устаревшим.\nQA-123: NEW",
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
    `Статус по данным AWP; может быть устаревшим.\nQA-123 — ${("Задача all важно https://example.com " + "x".repeat(200)).slice(0, 120)}: NEW`,
  );
  expect(manager.query.mock.calls[0]![0]).toContain("w.title");
});
