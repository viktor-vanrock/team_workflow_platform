import { afterEach, expect, it, vi } from "vitest";

import { DevMmBindingController } from "../../../apps/api/src/workspace/dev-mm-binding.controller.ts";
import {
  consumeDevMmBindingChallenge,
  revokeDevMmBinding,
} from "../../../packages/runtime-composition/src/mattermost/dev-mm-binding-challenges.ts";

vi.mock("../../../packages/runtime-composition/src/mattermost/dev-mm-binding-challenges.ts", () => ({
  consumeDevMmBindingChallenge: vi.fn(),
  revokeDevMmBinding: vi.fn(),
}));

const flags = {
  AWP_ENVIRONMENT: "NON_PROD",
  AWP_SUPERADMIN_ENVIRONMENT: "dev",
  AWP_DEV_MATTERMOST_ENABLED: "true",
  AWP_DEV_HERMES_MM_POLLING_ENABLED: "true",
  AWP_DEV_HERMES_MM_BINDING_ENABLED: "true",
};
const request = { headers: {}, method: "POST" };
const principal = "816449ad-e01d-44da-a2db-2df4622fd45a";

function setup() {
  for (const [key, value] of Object.entries(flags)) vi.stubEnv(key, value);
  const interactionSession = vi.fn().mockResolvedValue({ principalId: principal });
  return {
    controller: new DevMmBindingController({} as never, { interactionSession } as never),
    interactionSession,
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

it("requires every dev flag before accessing session or service", async () => {
  const { controller, interactionSession } = setup();
  for (const [key, value] of Object.entries(flags)) {
    vi.stubEnv(key, "false");
    await expect(controller.consume(request, { token: "token", code: "code" })).rejects.toThrow();
    vi.stubEnv(key, value);
  }
  expect(interactionSession).not.toHaveBeenCalled();
  expect(consumeDevMmBindingChallenge).not.toHaveBeenCalled();
});

it("takes the principal only from the SSO interaction and rejects additional fields", async () => {
  const { controller, interactionSession } = setup();
  expect(await controller.consume(request, { token: "token", code: "code", principalId: "other" })).toEqual({ status: "INVALID" });
  expect(interactionSession).not.toHaveBeenCalled();
  vi.mocked(consumeDevMmBindingChallenge).mockResolvedValue("OK");
  expect(await controller.consume(request, { token: "token", code: "code" })).toEqual({ status: "OK" });
  expect(interactionSession).toHaveBeenCalledWith(request);
  expect(consumeDevMmBindingChallenge).toHaveBeenCalledWith(expect.anything(), process.env, principal, "token", "code");
});

it("fails closed on session errors and does not reveal the reason for a rejected challenge", async () => {
  const { controller, interactionSession } = setup();
  interactionSession.mockRejectedValueOnce(new Error("SESSION_DENIED"));
  await expect(controller.consume(request, { token: "token", code: "code" })).rejects.toThrow();
  expect(consumeDevMmBindingChallenge).not.toHaveBeenCalled();
  vi.mocked(consumeDevMmBindingChallenge).mockResolvedValue("EXPIRED");
  expect(await controller.consume(request, { token: "token", code: "code" })).toEqual({ status: "INVALID" });
});

it("revokes only the session principal and rejects a target in the request", async () => {
  const { controller, interactionSession } = setup();
  expect(await controller.revoke(request, { principalId: "other" })).toEqual({ status: "INVALID" });
  expect(interactionSession).not.toHaveBeenCalled();
  vi.mocked(revokeDevMmBinding).mockResolvedValue("OK");
  expect(await controller.revoke(request, {})).toEqual({ status: "OK" });
  expect(revokeDevMmBinding).toHaveBeenCalledWith(expect.anything(), process.env, principal);
});
