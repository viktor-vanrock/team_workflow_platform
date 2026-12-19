import { expect, it, vi } from "vitest";

import { devMattermostBotUserId } from "../../../packages/runtime-composition/src/mattermost/dev-mattermost-policy.ts";
import {
  DevMmPollHttp,
  DevMmPollHttpError,
  devMmPollRetryAfter,
} from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-http.ts";

it("clamps Retry-After and falls back safely", () => {
  expect(devMmPollRetryAfter("30", 0)).toBe(30_000);
  expect(devMmPollRetryAfter("999999", 0)).toBe(300_000);
  expect(devMmPollRetryAfter("0", 0)).toBe(1_000);
  expect(devMmPollRetryAfter("invalid", 0)).toBe(15_000);
  expect(devMmPollRetryAfter("Thu, 01 Jan 1970 00:01:00 GMT", 0)).toBe(60_000);
});

it("checks bot identity and does not retry a 429 or leak its body", async () => {
  const get = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ id: devMattermostBotUserId }))
    .mockResolvedValueOnce(
      new Response("private body", { status: 429, headers: { "retry-after": "60" } }),
    );
  const http = new DevMmPollHttp({ authorizeGet: () => true } as never, get);
  await http.verifyBot();
  try {
    await http.page(0, 50);
    throw new Error("expected failure");
  } catch (error) {
    expect(error).toBeInstanceOf(DevMmPollHttpError);
    expect(error).toMatchObject({ code: "RATE_LIMITED", httpStatus: 429, retryAfterMs: 60_000 });
    expect(String(error)).not.toContain("private body");
  }
  expect(get).toHaveBeenCalledTimes(2);
  await expect(http.page(10, 50)).rejects.toThrow("DEV_MM_POLL_AUTH_DENIED");
  expect(get).toHaveBeenCalledTimes(2);
});
