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

  it("requires the separate creation consumer only with polling and the creation flag", () => {
    const creationEnabled = { ...enabled, AWP_DEV_MM_JIRA_CREATE_ENABLED: "true" };
    const creation = closeDispatcherOnlyWorkerContribution("dev-mm-jira-create", step);
    expect(devWorkerLoopKeys(true, creationEnabled)).toEqual([
      "qa-jira", "mattermost", "project-onboarding-probes", "dev-mm-poll", "dev-mm-jira-create",
    ]);
    expect(() => PilotNonLocalWorkerAppModule.register(source, [...base, polling, creation],
      devWorkerLoopKeys(true, creationEnabled))).not.toThrow();
    expect(() => PilotNonLocalWorkerAppModule.register(source, [...base, polling],
      devWorkerLoopKeys(true, creationEnabled))).toThrow("PILOT_NON_LOCAL_WORKER_BINDINGS_REQUIRED");
    expect(devWorkerLoopKeys(true, enabled)).not.toContain("dev-mm-jira-create");
    expect(devWorkerLoopKeys(false, creationEnabled)).not.toContain("dev-mm-jira-create");
    expect(devWorkerLoopKeys(true, { ...creationEnabled, AWP_DEV_HERMES_MM_POLLING_ENABLED: "false" }))
      .not.toContain("dev-mm-jira-create");
  });
});
