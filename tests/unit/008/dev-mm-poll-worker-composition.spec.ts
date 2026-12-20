import { describe, expect, it } from "vitest";

import { PilotNonLocalWorkerAppModule } from "../../../apps/worker/src/app.module.ts";
import { devWorkerLoopKeys } from "../../../packages/runtime-composition/src/pilot/composition.ts";
import { closeDispatcherOnlyWorkerContribution } from "../../../packages/runtime-composition/src/worker/contributions.ts";

const enabled = {
  AWP_ENVIRONMENT: "NON_PROD",
  AWP_SUPERADMIN_ENVIRONMENT: "dev",
  AWP_DEV_MATTERMOST_ENABLED: "true",
  AWP_DEV_HERMES_MM_POLLING_ENABLED: "true",
};

describe("dev polling worker composition", () => {
  const source = { isInitialized: true } as never;
  const step = { run: async () => undefined };
  const base = ["qa-jira", "mattermost", "project-onboarding-probes"].map((key) =>
    closeDispatcherOnlyWorkerContribution(key, step),
  );
  const polling = closeDispatcherOnlyWorkerContribution("dev-mm-poll", step);

  it("registers the exact worker contributions when polling is enabled", () => {
    expect(() =>
      PilotNonLocalWorkerAppModule.register(
        source,
        [...base, polling],
        devWorkerLoopKeys(true, enabled),
      ),
    ).not.toThrow();
    expect(() =>
      PilotNonLocalWorkerAppModule.register(source, base, devWorkerLoopKeys(true, enabled)),
    ).toThrow("PILOT_NON_LOCAL_WORKER_BINDINGS_REQUIRED");
  });

  it("rejects polling unless every dev gate and the Mattermost binding are present", () => {
    for (const key of Object.keys(enabled)) {
      const keys = devWorkerLoopKeys(true, { ...enabled, [key]: undefined });
      expect(keys).not.toContain("dev-mm-poll");
      expect(() => PilotNonLocalWorkerAppModule.register(source, [...base, polling], keys)).toThrow(
        "PILOT_NON_LOCAL_WORKER_BINDINGS_REQUIRED",
      );
    }
    expect(devWorkerLoopKeys(false, enabled)).not.toContain("dev-mm-poll");
    expect(() =>
      PilotNonLocalWorkerAppModule.register(source, base, devWorkerLoopKeys(true, {})),
    ).not.toThrow();
  });
});
