import { afterEach, describe, expect, it, vi } from "vitest";

import { DurableWorkerLoops } from "../../../apps/worker/src/app.module.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("dev Mattermost worker loop diagnostics", () => {
  it.each([
    { environment: "NON_PROD", superadmin: "dev", key: "mattermost", expected: true },
    { environment: "PROD", superadmin: "dev", key: "mattermost", expected: false },
    { environment: "NON_PROD", superadmin: "prod", key: "mattermost", expected: false },
    { environment: "NON_PROD", superadmin: "dev", key: "qa-jira", expected: false },
  ])("logs startup only for an active dev Mattermost loop", async (fixture) => {
    vi.stubEnv("AWP_ENVIRONMENT", fixture.environment);
    vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", fixture.superadmin);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const step = { run: vi.fn(async () => 0) };
    const loops = new DurableWorkerLoops([
      { key: fixture.key, recovery: step, dispatcher: step, commands: step },
    ] as never);
    loops.onModuleInit();
    await loops.onApplicationShutdown();
    if (fixture.expected)
      expect(log).toHaveBeenCalledExactlyOnceWith("DEV_MM_NOTIFY_LOOP state=STARTED code=OK");
    else expect(log).not.toHaveBeenCalled();
  });
});
