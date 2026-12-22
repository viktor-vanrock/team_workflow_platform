import { describe, expect, it, vi } from "vitest";

import { DevMmPollStore } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-store.ts";

const env = {
  AWP_ENVIRONMENT: "NON_PROD",
  AWP_SUPERADMIN_ENVIRONMENT: "dev",
  AWP_DEV_MATTERMOST_ENABLED: "true",
  AWP_DEV_HERMES_MM_POLLING_ENABLED: "true",
};

describe("dev MM polling store guard", () => {
  it("rejects every missing dev flag before accessing the database", () => {
    for (const key of Object.keys(env))
      expect(() => new DevMmPollStore({} as never, { ...env, [key]: undefined })).toThrow(
        "DEV_MM_POLL_STORE_DENIED",
      );
  });

  it("rejects malformed ownership and inputs before accessing the database", async () => {
    const store = new DevMmPollStore({} as never, env);
    await expect(store.acquire("bad-owner")).rejects.toThrow("DEV_MM_POLL_STORE_DENIED");
    await expect(store.initialize({} as never, "bad-post")).rejects.toThrow(
      "DEV_MM_POLL_INPUT_INVALID",
    );
    await expect(store.reserveDm({} as never, "bad-post", true)).rejects.toThrow(
      "DEV_MM_POLL_INPUT_INVALID",
    );
  });

  it("keeps a 15-second limit for bound users and 10 minutes for unbound users", async () => {
    const query = vi.fn().mockResolvedValue([{ ok: 1 }]);
    const source = {
      transaction: async (callback: (manager: { query: typeof query }) => Promise<unknown>) =>
        await callback({ query }),
    };
    const store = new DevMmPollStore(source as never, env);
    const lease = { owner: "owner", fence: "1", initialized: true, anchorPostId: null };
    const postId = "a".repeat(26);
    await store.reserveDm(lease, postId, true);
    expect(query.mock.calls.at(-1)![1]).toEqual(expect.arrayContaining([15]));
    await store.reserveDm(lease, postId, false);
    expect(query.mock.calls.at(-1)![1]).toEqual(expect.arrayContaining([600]));
    await store.reservePublic(lease, postId);
    expect(query.mock.calls.at(-1)![1]).toEqual(expect.arrayContaining([15]));
  });
});
