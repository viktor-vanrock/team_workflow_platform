import { expect, it, vi } from "vitest";

import { resolveDevMmPollBinding } from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-binding.ts";

it("rejects missing dev gates and invalid user IDs before reading bindings", async () => {
  const env = {
    AWP_ENVIRONMENT: "NON_PROD",
    AWP_SUPERADMIN_ENVIRONMENT: "dev",
    AWP_DEV_MATTERMOST_ENABLED: "true",
    AWP_DEV_HERMES_MM_POLLING_ENABLED: "true",
  };
  const manager = { query: vi.fn() };
  for (const key of Object.keys(env))
    await expect(
      resolveDevMmPollBinding(manager as never, { ...env, [key]: undefined }, "a".repeat(26)),
    ).rejects.toThrow("DEV_MM_POLL_BINDING_DENIED");
  await expect(resolveDevMmPollBinding(manager as never, env, "bad")).rejects.toThrow(
    "DEV_MM_POLL_BINDING_DENIED",
  );
  expect(manager.query).not.toHaveBeenCalled();
});
