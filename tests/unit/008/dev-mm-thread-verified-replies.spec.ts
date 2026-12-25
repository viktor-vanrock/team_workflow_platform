import { beforeEach, expect, it, vi } from "vitest";

import { readDevMmLiveAssignees } from "../../../packages/runtime-composition/src/mattermost/dev-mm-live-assignees.ts";
import { verifyDevMmThreadReplies } from "../../../packages/runtime-composition/src/mattermost/dev-mm-thread-verified-replies.ts";

vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-live-assignees.ts", () => ({ readDevMmLiveAssignees: vi.fn() }));

const assignee = { connectionId: "connection", login: "ivan", displayName: "Иван Ивашкин", tasks: [{
  binding_id: "binding", connection_id: "connection", external_entity_id: "1", classification: "INTERNAL",
  external_key: "QA-1", title: "Задача", status: "NEW",
}] };
const input = { source: {} as never, env: {}, authorId: "author", principalId: "principal", readIdentity: vi.fn(), replies: [
  { postId: "one", sourcePostId: "root", message: "Иван Ивашкин — связанные с AWP задачи:\nQA-1 — Задача: NEW" },
  { postId: "two", sourcePostId: "root", message: "QA-1" },
  { postId: "statuses", sourcePostId: "root", message: "NEW" },
  { postId: "old", sourcePostId: "root", message: "QA-2" },
] };

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(readDevMmLiveAssignees).mockResolvedValue({ state: "OK", assignees: [assignee] });
});

it("allows only confirmed replies matching current authorized facts", async () => {
  expect(await verifyDevMmThreadReplies(input)).toEqual(input.replies.slice(0, 3));
});

it("fails closed on revoked access or unavailable task data", async () => {
  vi.mocked(readDevMmLiveAssignees).mockResolvedValueOnce({ state: "DENIED" }).mockResolvedValueOnce({ state: "UNAVAILABLE" });
  await expect(verifyDevMmThreadReplies(input)).rejects.toThrow("DEV_MM_POLL_AUTH_DENIED");
  await expect(verifyDevMmThreadReplies(input)).rejects.toThrow("DEV_MM_THREAD_CONTEXT_UNAVAILABLE");
});
