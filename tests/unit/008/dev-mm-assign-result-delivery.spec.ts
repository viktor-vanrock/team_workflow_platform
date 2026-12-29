import { expect, it, vi } from "vitest";

import {
  devMattermostBotUserId,
  devMattermostChannelId,
} from "../../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import { deliverDevMmAssignResult } from "../../../packages/runtime-composition/src/mattermost/dev-mm-assign-result-delivery.ts";

const result = {
  id: "11111111-1111-4111-8111-111111111111",
  authorId: "a".repeat(26),
  principalId: "22222222-2222-4222-8222-222222222222",
  channelId: devMattermostChannelId,
  sourcePostId: "b".repeat(26),
  rootId: "c".repeat(26),
  state: "APPLIED" as const,
  issueKey: "RNDB2C-1",
};
const lease = { owner: "owner", fence: "1", initialized: true, anchorPostId: null };
function fixture() {
  let reserved = false;
  const check = vi.fn(async (_lease: unknown, _result: unknown, reserve: boolean) => {
    if (!reserve) return true;
    if (reserved) return false;
    reserved = true;
    return true;
  });
  const source = {
    id: result.sourcePostId,
    user_id: result.authorId,
    channel_id: devMattermostChannelId,
    root_id: result.rootId,
    message: "@awp-bot смени исполнителя",
    type: "",
    delete_at: 0,
    edit_at: 0,
  };
  const fetchPage = vi.fn(async () => ({ order: [source.id], posts: { [source.id]: source } }));
  const gate = { claim: vi.fn(), close: vi.fn() };
  const post = vi.fn(async (_path: string, body: unknown) =>
    Response.json({
      id: "d".repeat(26),
      ...(body as object),
      user_id: devMattermostBotUserId,
      type: "",
      delete_at: 0,
    }),
  );
  const input = {
    store: { check },
    poll: { renew: vi.fn() },
    lease,
    result,
    authorization: { publicDelivery: () => gate },
    post,
    fetchPage,
  };
  return {
    input: input as unknown as Parameters<typeof deliverDevMmAssignResult>[0],
    check,
    post,
    source,
    gate,
  };
}

it("sends the result once to the author's original thread", async () => {
  const test = fixture();
  expect(await deliverDevMmAssignResult(test.input)).toBe("DELIVERED");
  expect(test.post).toHaveBeenCalledWith("/api/v4/posts", {
    channel_id: devMattermostChannelId,
    root_id: result.rootId,
    message: "Исполнитель задачи RNDB2C-1 изменён.",
  });
  expect(await deliverDevMmAssignResult(test.input)).toBe("SKIPPED");
  expect(test.post).toHaveBeenCalledOnce();
});

it("does not send after revoked access or a changed source", async () => {
  const test = fixture();
  test.check.mockResolvedValueOnce(false);
  expect(await deliverDevMmAssignResult(test.input)).toBe("SKIPPED");
  test.source.edit_at = 1;
  expect(await deliverDevMmAssignResult(test.input)).toBe("SKIPPED");
  expect(test.post).not.toHaveBeenCalled();
});

it("never retries an uncertain post and warns against repeating an ambiguous assignment", async () => {
  const test = fixture();
  test.post.mockRejectedValueOnce(new Error("timeout"));
  test.input.result = { ...result, state: "AMBIGUOUS" };
  expect(await deliverDevMmAssignResult(test.input)).toBe("UNKNOWN");
  expect(await deliverDevMmAssignResult(test.input)).toBe("SKIPPED");
  expect(test.post).toHaveBeenCalledOnce();
  expect(test.post.mock.calls[0]![1]).toMatchObject({
    message: expect.stringContaining("Проверьте задачу в Jira"),
  });
});

it("does not send if access changes after reservation", async () => {
  const test = fixture();
  test.check.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  expect(await deliverDevMmAssignResult(test.input)).toBe("UNKNOWN");
  expect(test.post).not.toHaveBeenCalled();
});
