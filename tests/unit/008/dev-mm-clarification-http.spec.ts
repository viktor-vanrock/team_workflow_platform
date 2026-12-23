import { expect, it, vi } from "vitest";

import { openDevMmClarificationHttp } from "../../../packages/runtime-composition/src/mattermost/dev-mm-clarification-http.ts";

const authorId = "a".repeat(26);
const channelId = "b".repeat(26);
const make = () => {
  let closed = false;
  let allowed = true;
  const gate = {
    claimDirect: vi.fn(),
    acceptDirectChannel: vi.fn(),
    authorizeGet: vi.fn(
      (path: string) => !closed && path.startsWith(`/api/v4/channels/${channelId}/posts?`),
    ),
    close: vi.fn(() => {
      closed = true;
    }),
  };
  const get = vi.fn().mockResolvedValue(Response.json({ posts: {} }));
  const post = vi.fn().mockResolvedValue(Response.json({ id: channelId }));
  const assertActive = vi.fn(async () => allowed);
  return {
    input: {
      authorization: { clarificationRead: () => gate } as never,
      authorId,
      channelId,
      assertActive,
      get,
      post,
    },
    gate,
    get,
    post,
    revoke: () => {
      allowed = false;
    },
  };
};

it("reads only bounded pages for the verified channel and closes its gate", async () => {
  const { input, gate, get } = make();
  const reader = await openDevMmClarificationHttp(input);
  expect(await reader.page(0, 50)).toEqual({ posts: {} });
  expect(get).toHaveBeenCalledWith(`/api/v4/channels/${channelId}/posts?page=0&per_page=50`);
  await expect(reader.page(10, 50)).rejects.toThrow("DEV_MM_CLARIFICATION_ACCESS_DENIED");
  await expect(reader.page(0, 51)).rejects.toThrow("DEV_MM_CLARIFICATION_ACCESS_DENIED");
  reader.close();
  expect(gate.close).toHaveBeenCalledOnce();
  await expect(reader.page(0, 50)).rejects.toThrow("DEV_MM_CLARIFICATION_ACCESS_DENIED");
});

it("refuses a changed channel or revoked authority before or after a read", async () => {
  const wrong = make();
  wrong.post.mockResolvedValue(Response.json({ id: "c".repeat(26) }));
  await expect(openDevMmClarificationHttp(wrong.input)).rejects.toThrow(
    "DEV_MM_CLARIFICATION_ACCESS_DENIED",
  );
  expect(wrong.gate.close).toHaveBeenCalledOnce();
  const revoked = make();
  const reader = await openDevMmClarificationHttp(revoked.input);
  revoked.get.mockImplementationOnce(async () => {
    revoked.revoke();
    return Response.json({ private: "data" });
  });
  await expect(reader.page(0, 50)).rejects.toThrow("DEV_MM_CLARIFICATION_ACCESS_DENIED");
  await expect(reader.page(0, 50)).rejects.toThrow("DEV_MM_CLARIFICATION_ACCESS_DENIED");
  expect(revoked.get).toHaveBeenCalledOnce();
});

it("closes the capability on failure to verify the direct channel", async () => {
  const { input, post, gate } = make();
  post.mockResolvedValue(new Response(null, { status: 429, headers: { "retry-after": "60" } }));
  await expect(openDevMmClarificationHttp(input)).rejects.toMatchObject({
    code: "RATE_LIMITED",
    retryAfterMs: 60_000,
  });
  expect(gate.close).toHaveBeenCalledOnce();
});
