import { describe, expect, it, vi } from "vitest";

import { startCorporateWorkerHost } from "../../../apps/worker/src/corporate-host.ts";
import * as standardHost from "../../../apps/worker/src/corporate-host-standard.ts";
import * as runtime from "../../../packages/runtime-composition/src/index.ts";

describe("corporate worker host", () => {
  it("logs the step and a safe error class for an unexpected dev startup failure", async () => {
    vi.stubEnv("AWP_ENVIRONMENT", "NON_PROD");
    vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "dev");
    vi.stubEnv("AWP_DEV_WORKER_CONFIG_SOURCE", "DB");
    const source = { isInitialized: false, initialize: async () => { throw new TypeError("secret@example.com"); } };
    vi.spyOn(runtime, "prepareDevQaDatabase").mockReturnValue({ source, assertUnchanged: () => undefined } as never);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(startCorporateWorkerHost()).rejects.toThrow("CORPORATE_WORKER_DEV_STARTUP_FAILED");
      expect(log).toHaveBeenCalledWith("worker.startup.step=database_connect");
      expect(errorLog).toHaveBeenCalledWith("CORPORATE_WORKER_DEV_STARTUP_FAILED step=database_connect errorClass=TypeError");
      expect(JSON.stringify(errorLog.mock.calls)).not.toContain("secret@example.com");
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  });
  it("rejects local, production or incomplete configuration before opening the database", async () => {
    const load = vi.spyOn(runtime, "loadEnvironment");
    const source = vi.spyOn(runtime, "createWorkspaceInstallationDataSource");
    for (const environment of [
      { profile: "local", environmentScope: "LOCAL" },
      { profile: "non-local", environmentScope: "PLATFORM_PROD", deployment: {} },
      { profile: "non-local", environmentScope: "NON_PROD" },
      { profile: "non-local", environmentScope: "NON_PROD", deployment: {} },
    ]) {
      load.mockReturnValue(environment as never);
      await expect(startCorporateWorkerHost({} as never)).rejects.toThrow(
        "CORPORATE_WORKER_HOST_CONFIGURATION_REQUIRED",
      );
    }
    expect(source).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
  it.each([
    { AWP_ENVIRONMENT: "PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" },
    { AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: undefined },
  ])("does not enter DB worker mode when either dev flag is absent: %j", async (flags) => {
    vi.stubEnv("AWP_ENVIRONMENT", flags.AWP_ENVIRONMENT);
    vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", flags.AWP_SUPERADMIN_ENVIRONMENT);
    vi.stubEnv("AWP_DEV_WORKER_CONFIG_SOURCE", "DB");
    const original = vi.spyOn(standardHost, "startCorporateWorkerHostStandard").mockResolvedValue({} as never);
    const prepare = vi.spyOn(runtime, "prepareDevQaDatabase");
    const load = vi.spyOn(runtime, "loadDevQaDeployment");
    try {
      await startCorporateWorkerHost();
      expect(original).toHaveBeenCalledOnce();
      expect(prepare).not.toHaveBeenCalled();
      expect(load).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  });
  it("fails closed with a safe code when no dev deployment is published", async () => {
    vi.stubEnv("AWP_ENVIRONMENT", "NON_PROD");
    vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "dev");
    vi.stubEnv("AWP_DEV_WORKER_CONFIG_SOURCE", "DB");
    const destroy = vi.fn(async () => undefined);
    const source = { isInitialized: true, initialize: async () => undefined, destroy };
    vi.spyOn(runtime, "prepareDevQaDatabase").mockReturnValue({ source, assertUnchanged: () => undefined } as never);
    vi.spyOn(runtime, "loadDevQaDeployment").mockRejectedValue(new Error("CORPORATE_QA_DEPLOYMENT_NOT_FOUND"));
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(startCorporateWorkerHost()).rejects.toThrow("CORPORATE_WORKER_DEV_DEPLOYMENT_NOT_FOUND");
      expect(log).toHaveBeenCalledWith("CORPORATE_WORKER_DEV_DEPLOYMENT_NOT_FOUND");
      expect(destroy).toHaveBeenCalledOnce();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  });
  it.each([
    ["CORPORATE_QA_IMAGE_DIGEST_INVALID", "CORPORATE_WORKER_DEV_DIGEST_INVALID"],
    ["CORPORATE_QA_DEPLOYMENT_HASH_MISMATCH", "CORPORATE_WORKER_DEV_DEPLOYMENT_INVALID"],
    ["CORPORATE_QA_DEPLOYMENT_SCOPE_MISMATCH", "CORPORATE_WORKER_DEV_DEPLOYMENT_INVALID"],
    ["CORPORATE_QA_DEPLOYMENT_AMBIGUOUS", "CORPORATE_WORKER_DEV_DEPLOYMENT_AMBIGUOUS"],
  ])("reports safe worker startup code for %s", async (cause, code) => {
    vi.stubEnv("AWP_ENVIRONMENT", "NON_PROD");
    vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "dev");
    vi.stubEnv("AWP_DEV_WORKER_CONFIG_SOURCE", "DB");
    const source = { isInitialized: true, initialize: async () => undefined, destroy: async () => undefined };
    vi.spyOn(runtime, "prepareDevQaDatabase").mockReturnValue({ source, assertUnchanged: () => undefined } as never);
    vi.spyOn(runtime, "loadDevQaDeployment").mockRejectedValue(new Error(cause));
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(startCorporateWorkerHost()).rejects.toThrow(code);
      expect(log).toHaveBeenCalledWith(code);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  });
  it.each(["zero bindings", "two bindings", "foreign project", "foreign endpoint"])(
    "rejects %s with a safe code during dev worker startup",
    async (scenario) => {
      vi.stubEnv("AWP_ENVIRONMENT", "NON_PROD");
      vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "dev");
      vi.stubEnv("AWP_DEV_WORKER_CONFIG_SOURCE", "DB");
      const bindingRef = { id: "qa-jira-binding", version: 1, contentHash: `sha256:${"a".repeat(64)}` };
      const binding = { provider: "jira", ref: bindingRef };
      const deployment = {
        workspaceId: runtime.devQaWorkspaceId,
        projectIds: [scenario === "foreign project" ? "other-project" : runtime.devQaProjectId],
        connectorBindings: scenario === "zero bindings" ? [] : scenario === "two bindings" ? [binding, binding] : [binding],
      };
      const publications = [{
        kind: "CONNECTOR_BINDING", ref: bindingRef,
        document: { provider: "jira", projects: [{
          projectId: runtime.devQaProjectId,
          connectorKey: "jira.operational-authority",
          endpoint: scenario === "foreign endpoint" ? "https://other.example" : "https://tasks.sberdevices.ru",
          integrationBindingRef: { id: "0f8d6676-95bd-4fc2-bda8-bf6d9f149104", version: 1, contentHash: bindingRef.contentHash },
          profileRef: { id: "0f8d6676-95bd-4fc2-bda8-bf6d9f149103", version: 1, contentHash: bindingRef.contentHash },
          connectionRef: { id: "0f8d6676-95bd-4fc2-bda8-bf6d9f149101", version: 1, contentHash: bindingRef.contentHash },
        }] },
      }];
      const source = { isInitialized: true, initialize: async () => undefined, destroy: async () => undefined, query: vi.fn() };
      vi.spyOn(runtime, "prepareDevQaDatabase").mockReturnValue({ source, assertUnchanged: () => undefined } as never);
      vi.spyOn(runtime, "loadDevQaDeployment").mockResolvedValue(deployment as never);
      vi.spyOn(runtime, "PublishedDeploymentReferences").mockImplementation(
        function () { return { load: async () => ({ publications }) }; } as never,
      );
      const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        await expect(startCorporateWorkerHost()).rejects.toThrow("CORPORATE_WORKER_DEV_JIRA_BINDING_INVALID");
        expect(log).toHaveBeenCalledWith("CORPORATE_WORKER_DEV_JIRA_BINDING_INVALID");
        expect(source.query).not.toHaveBeenCalled();
      } finally {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
      }
    },
  );
  it("retains the startup error even when database cleanup also fails", async () => {
    vi.spyOn(runtime, "loadEnvironment").mockReturnValue({
      profile: "non-local",
      environmentScope: "NON_PROD",
      deployment: { workspaceId: "workspace", projectIds: ["project"] },
    } as never);
    const destroy = vi.fn(async () => {
      throw new Error("cleanup failed");
    });
    vi.spyOn(runtime, "createWorkspaceInstallationDataSource").mockReturnValue({
      isInitialized: true,
      initialize: async () => {
        throw new Error("startup failed");
      },
      destroy,
    } as never);
    await expect(startCorporateWorkerHost()).rejects.toThrow("startup failed");
    expect(destroy).toHaveBeenCalledOnce();
    vi.restoreAllMocks();
  });
});
