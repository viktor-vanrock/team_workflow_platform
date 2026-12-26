import { beforeEach, expect, it, vi } from "vitest";

import { currentDevMmPollReadAuthority } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts";
import { DevMmPollStore } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-store.ts";

vi.mock(
  "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-read-authority.ts",
  () => ({
    currentDevMmPollReadAuthority: vi.fn(),
  }),
);

const env = {
  AWP_ENVIRONMENT: "NON_PROD",
  AWP_SUPERADMIN_ENVIRONMENT: "dev",
  AWP_DEV_MATTERMOST_ENABLED: "true",
  AWP_DEV_HERMES_MM_POLLING_ENABLED: "true",
};
const principalId = "00000000-0000-4000-8000-000000000001";
const input = {
  postId: "a".repeat(26),
  authorId: "b".repeat(26),
  principalId,
  clarificationId: "00000000-0000-4000-8000-000000000002",
  channelId: "c".repeat(26),
  promptPostId: "d".repeat(26),
};
const lease = { owner: "owner", fence: "1", initialized: true, anchorPostId: null };

beforeEach(() => {
  vi.mocked(currentDevMmPollReadAuthority).mockReset().mockResolvedValue({
    state: "ALLOWED",
    principalId,
  });
});

it("records prompt and sent state in one fenced transaction", async () => {
  const query = vi.fn().mockResolvedValue([{ id: 1 }]);
  const transaction = vi.fn(
    async (fn: (manager: { query: typeof query }) => Promise<void>) => await fn({ query }),
  );
  const store = new DevMmPollStore({ transaction } as never, env);
  await store.recordClarificationDm(lease, input);
  expect(transaction).toHaveBeenCalledOnce();
  expect(query).toHaveBeenCalledTimes(3);
  expect(query.mock.calls[1]![0]).toContain("c.expires_at>clock_timestamp()");
  expect(query.mock.calls[1]![0]).toContain("i.dm_state='IN_FLIGHT'");
  expect(query.mock.calls[2]![0]).toContain("dm_state='SENT'");
});

it("fails closed on revoked rights, lost lease or missing pending prompt", async () => {
  const query = vi.fn().mockResolvedValue([{ id: 1 }]);
  const source = {
    transaction: async (fn: (manager: { query: typeof query }) => Promise<void>) =>
      await fn({ query }),
  };
  const store = new DevMmPollStore(source as never, env);
  vi.mocked(currentDevMmPollReadAuthority).mockResolvedValueOnce({ state: "DENIED" });
  await expect(store.recordClarificationDm(lease, input)).rejects.toThrow(
    "DEV_MM_POLL_AUTH_DENIED",
  );
  expect(query).toHaveBeenCalledTimes(1);
  query.mockReset().mockResolvedValueOnce([]);
  await expect(store.recordClarificationDm(lease, input)).rejects.toThrow("DEV_MM_POLL_LEASE_LOST");
  query
    .mockReset()
    .mockResolvedValueOnce([{ id: 1 }])
    .mockResolvedValueOnce([]);
  await expect(store.recordClarificationDm(lease, input)).rejects.toThrow(
    "DEV_MM_POLL_STATE_CONFLICT",
  );
  expect(query).toHaveBeenCalledTimes(2);
});

it("limits and fairly rotates both pending and processing clarifications", async () => {
  const query = vi
    .fn()
    .mockResolvedValueOnce([{ id: 1 }])
    .mockResolvedValueOnce([]);
  const source = {
    transaction: async (fn: (manager: { query: typeof query }) => Promise<unknown>) =>
      await fn({ query }),
  };
  const store = new DevMmPollStore(source as never, env);
  expect(await store.nextClarification(lease)).toBeNull();
  const sql = String(query.mock.calls[1]![0]);
  expect(sql).toContain("checked_at<clock_timestamp()-interval '15 seconds'");
  expect(sql).toContain("ORDER BY checked_at ASC NULLS FIRST,id");
  expect(sql).not.toContain("state='PROCESSING' OR checked_at");
});
