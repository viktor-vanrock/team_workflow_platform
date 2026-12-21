import { expect, it, vi } from "vitest";

import { currentDevMmPollReadAuthority } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts";
import {
  answerDevMmPollRequest,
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
