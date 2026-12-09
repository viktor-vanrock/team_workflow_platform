import "../../../apps/api/node_modules/reflect-metadata/Reflect.js";

import { describe, expect, it, vi } from "vitest";

import { HealthController } from "../../../apps/api/src/health.controller.ts";

describe("dev API health", () => {
  it("reports database readiness independently of absent providers", async () => {
    const providers = {
      jira: "NOT_CONFIGURED",
      gitlab: "NOT_CONFIGURED",
      mattermost: "NOT_CONFIGURED",
      signing: "NOT_CONFIGURED",
    };
    const devReadiness = vi
      .fn()
      .mockResolvedValueOnce({ ready: true, reasonCode: "READY", providers })
      .mockResolvedValueOnce({ ready: false, reasonCode: "DATABASE_UNAVAILABLE", providers });
    const controller = new HealthController({ devReadiness } as never);
    const status = vi.fn();
    expect(await controller.ready({ status })).toMatchObject({ status: "UP", providers });
    expect(status).toHaveBeenLastCalledWith(200);
    expect(await controller.ready({ status })).toMatchObject({ status: "DOWN", providers });
    expect(status).toHaveBeenLastCalledWith(503);
  });
  it("keeps the ordinary deployment readiness path", async () => {
    const controller = new HealthController({
      readiness: async () => ({ ready: false, reasonCode: "DEPLOYMENT_INPUT_UNAVAILABLE" }),
    } as never);
    const status = vi.fn();
    expect(await controller.ready({ status })).toMatchObject({ status: "DOWN" });
    expect(status).toHaveBeenCalledWith(503);
  });
});
