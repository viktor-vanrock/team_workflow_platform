import { describe, expect, it } from "vitest";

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
});
