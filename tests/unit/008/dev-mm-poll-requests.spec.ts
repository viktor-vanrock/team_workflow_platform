import { expect, it } from "vitest";

import { parseDevMmPollRequest } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-requests.ts";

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
