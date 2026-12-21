import { afterEach, expect, it, vi } from "vitest";

import {
  logDevMmPoll,
  logDevMmPollLoop,
} from "../../../packages/runtime-composition/src/mattermost/dev-mm-poll-diagnostics.ts";

afterEach(() => vi.restoreAllMocks());

it("logs only the closed polling fields and normalizes invalid HTTP statuses", () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  logDevMmPoll("FAILED", "TIMEOUT", Number.NaN);
  logDevMmPoll("FAILED", "RATE_LIMITED", 429);
  logDevMmPollLoop("STOPPED", "ANCHOR_MISSING");
  expect(log.mock.calls).toEqual([
    ["DEV_MM_POLL state=FAILED code=TIMEOUT httpStatus=0"],
    ["DEV_MM_POLL state=FAILED code=RATE_LIMITED httpStatus=429"],
    ["DEV_MM_POLL_LOOP state=STOPPED code=ANCHOR_MISSING"],
  ]);
});
