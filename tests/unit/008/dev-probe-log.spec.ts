import { describe, expect, it, vi } from "vitest";

import {
  logDevProbeRejection,
  logDevProbeResults,
} from "../../../apps/worker/src/corporate-contributions.ts";
import {
  devQaProjectId,
  devQaWorkspaceId,
} from "../../../packages/runtime-composition/src/pilot/dev-qa-config.ts";

describe("dev probe logging", () => {
  it("logs one whitelisted rejection only in the demo dev scope", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const scope = { workspaceId: devQaWorkspaceId, projectId: devQaProjectId };
      const env = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" };
      logDevProbeRejection(scope, "REPORT_INVALID", env);
      logDevProbeRejection(scope, "PROVIDER_DEADLINE", { ...env, AWP_ENVIRONMENT: "PROD" });
      logDevProbeRejection({ ...scope, projectId: "other" }, "REPORT_INVALID", env);
      logDevProbeRejection(scope, "secret" as never, env);
      expect(log.mock.calls).toEqual([["DEV_JIRA_PROBE_REJECTED code=REPORT_INVALID"]]);
    } finally {
      log.mockRestore();
    }
  });
  it("logs only safe committed demo operation and status fields with both flags", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const env = { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" };
      const observation = {
        workspaceId: devQaWorkspaceId,
        projectId: devQaProjectId,
        operation: "request.create",
        status: "AVAILABLE",
        secret: "do-not-log",
      };
      logDevProbeResults(
        [observation, { ...observation, operation: "request.read", status: "UNAVAILABLE" }],
        env,
      );
      expect(log.mock.calls).toEqual([
        ["DEV_JIRA_PROBE operation=request.create status=AVAILABLE"],
        ["DEV_JIRA_PROBE operation=request.read status=UNAVAILABLE"],
      ]);
      log.mockClear();
      logDevProbeResults([observation], { ...env, AWP_ENVIRONMENT: "PROD" });
      logDevProbeResults([observation], { ...env, AWP_SUPERADMIN_ENVIRONMENT: "prod" });
      logDevProbeResults(
        [
          { ...observation, projectId: "other" },
          { ...observation, operation: "secret" },
          { ...observation, status: "secret" },
        ],
        env,
      );
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
});
