import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createJiraDialect,
  JiraHttpRequestCreatePort,
  JiraRestClient,
  JiraTransportError,
} from "../../../packages/connector-jira/src/index.ts";
import { PersistentJiraRequestCreatePort } from "../../../packages/connector-jira-persistence-typeorm/src/request-create.persistence.ts";
import { TypeOrmCommandDeliveryStore } from "../../../packages/platform-persistence-typeorm/src/index.ts";
import {
  corporateJiraDeferredReason,
  createQaJiraCorporateWorkerSteps,
  logDevJiraCreateStage,
  logDevJiraPostFailure,
} from "../../../packages/runtime-composition/src/jira/qa-corporate-worker-steps.ts";
import { NetworkRequestError } from "../../../packages/runtime-composition/src/pilot/network-policy.ts";

afterEach(() => vi.restoreAllMocks());

describe("corporate Jira worker steps", () => {
  it("exposes only explicitly allowed deferred reasons", () => {
    expect(corporateJiraDeferredReason(new Error("PILOT_PIN_CONFLICT"))).toBe("PILOT_PIN_CONFLICT");
    expect(
      corporateJiraDeferredReason(new Error("PROJECT_EFFECT_ONBOARDING_VERSION_CONFLICT")),
    ).toBe("PROJECT_EFFECT_ONBOARDING_VERSION_CONFLICT");
    expect(corporateJiraDeferredReason(new Error("PILOT_PIN_CONFLICT user@example.test"))).toBe(
      "OTHER_ERROR",
    );
    expect(corporateJiraDeferredReason(new Error("DEPLOYMENT_REVISION_STALE"))).toBe(
      "DEPLOYMENT_REVISION_STALE",
    );
    expect(corporateJiraDeferredReason(new TypeError("secret user@example.test"))).toBe(
      "OTHER_TYPE_ERROR",
    );
    expect(corporateJiraDeferredReason({ message: "PILOT_PIN_CONFLICT" })).toBe("OTHER");
  });

  it("logs the safe guard reason on a deferred command", async () => {
    const command = { id: "command", workspaceId: "workspace", projectId: "project" };
    vi.spyOn(TypeOrmCommandDeliveryStore.prototype, "claim").mockResolvedValue([
      { outbox: {} } as never,
    ]);
    vi.spyOn(TypeOrmCommandDeliveryStore.prototype, "acknowledgeEnqueued").mockResolvedValue(
      command as never,
    );
    vi.spyOn(TypeOrmCommandDeliveryStore.prototype, "load").mockResolvedValue(command as never);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const steps = createQaJiraCorporateWorkerSteps({
      source: { isInitialized: true },
      environment: {
        profile: "non-local",
        environmentScope: "NON_PROD",
        deployment: { workspaceId: "workspace", projectIds: ["project"] },
      },
      grants: [],
      factories: {},
      commands: {
        guard: {
          assertCommandAllowed: async () => {
            throw new Error("PILOT_PIN_CONFLICT");
          },
        },
      },
      createObservation: { read: vi.fn() },
    } as never);
    await steps.dispatcher.run();
    expect(await steps.commands.run()).toBe(0);
    expect(log).toHaveBeenCalledWith(
      "CORPORATE_JIRA_COMMAND_DEFERRED reasonCode=PILOT_PIN_CONFLICT",
    );
  });

  it("reports Jira creation before persistence even when recording fails", async () => {
    const onCreated = vi.fn();
    const create = vi.fn().mockResolvedValue({ externalEntityId: "secret-jira-id" });
    const recordCreated = vi.fn().mockRejectedValue(new Error("failed"));
    const port = new PersistentJiraRequestCreatePort(
      { create } as never,
      { markInProgress: vi.fn(), recordCreated } as never,
      { effectId: "effect" } as never,
      { onCreated },
    );
    await expect(port.create({ fields: {}, marker: "effect" })).rejects.toThrow("failed");
    expect(onCreated).toHaveBeenCalledOnce();
    expect(onCreated).toHaveBeenCalledWith();
    expect(onCreated.mock.invocationCallOrder[0]).toBeLessThan(
      recordCreated.mock.invocationCallOrder[0]!,
    );
  });
  it("quarantines a create failure but not a later read-back failure", async () => {
    const markCreateOutcomeUnknown = vi.fn().mockResolvedValue(undefined);
    const effects = {
      markInProgress: vi.fn(),
      recordCreated: vi.fn(),
      assertClaim: vi.fn(),
      markCreateOutcomeUnknown,
    };
    const create = vi
      .fn()
      .mockRejectedValueOnce(new Error("failed"))
      .mockResolvedValueOnce({ externalEntityId: "jira" });
    const port = new PersistentJiraRequestCreatePort(
      { create, observe: vi.fn().mockRejectedValue(new Error("read failed")) } as never,
      effects as never,
      { effectId: "effect" } as never,
      { ambiguousOnCreateFailure: true },
    );
    await expect(port.create({ fields: {}, marker: "effect" })).rejects.toThrow("failed");
    expect(markCreateOutcomeUnknown).toHaveBeenCalledOnce();
    await port.create({ fields: {}, marker: "effect" });
    await expect(port.observe("jira")).rejects.toThrow("read failed");
    expect(markCreateOutcomeUnknown).toHaveBeenCalledOnce();
  });
  it("logs only bounded POST failure categories and status in dev", () => {
    vi.stubEnv("AWP_ENVIRONMENT", "NON_PROD");
    vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "dev");
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      logDevJiraPostFailure("REQUEST", new NetworkRequestError("TIMEOUT"));
      logDevJiraPostFailure("REQUEST", new NetworkRequestError("NETWORK"));
      logDevJiraPostFailure("REQUEST", new JiraTransportError("private", 503));
      logDevJiraPostFailure("RESPONSE", new Error("private response id"));
      logDevJiraPostFailure("REQUEST", new Error("private error id"));
      expect(log.mock.calls.map(([message]) => message)).toEqual([
        "DEV_JIRA_CREATE code=POST_FAILED category=TIMEOUT",
        "DEV_JIRA_CREATE code=POST_FAILED category=NETWORK",
        "DEV_JIRA_CREATE code=POST_FAILED category=HTTP status=503",
        "DEV_JIRA_CREATE code=POST_FAILED category=RESPONSE_PARSE",
        "DEV_JIRA_CREATE code=POST_FAILED category=OTHER",
      ]);
      vi.stubEnv("AWP_ENVIRONMENT", "PROD");
      logDevJiraPostFailure("REQUEST", new NetworkRequestError("TIMEOUT"));
      expect(log).toHaveBeenCalledTimes(5);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reports POST and response parse failures without changing the thrown error", async () => {
    const onPostFailure = vi.fn();
    const transport = vi
      .fn()
      .mockResolvedValueOnce(new Response("bad", { status: 503 }))
      .mockResolvedValueOnce(new Response("bad json", { status: 201 }));
    const port = new JiraHttpRequestCreatePort({
      client: new JiraRestClient({
        baseUrl: "http://localhost",
        environment: "LOCAL",
        allowedOrigins: ["http://localhost"],
        transport,
      }),
      dialect: createJiraDialect("jira-cloud-v3"),
      projectId: "100",
      issueTypeId: "1",
      markerFieldId: "customfield_1",
      onPostFailure,
    });
    await expect(port.create({ fields: {}, marker: "effect" })).rejects.toThrow("JIRA_HTTP_503");
    await expect(port.create({ fields: {}, marker: "effect" })).rejects.toThrow(
      "JIRA_REQUEST_CREATE_RESPONSE_INVALID",
    );
    expect(onPostFailure.mock.calls.map(([phase]) => phase)).toEqual(["REQUEST", "RESPONSE"]);
  });
  it("logs only whitelisted stages and UUID suffixes with both dev flags", () => {
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    const draftId = "83c76017-8e71-442d-912c-4b29104e1341";
    vi.stubEnv("AWP_ENVIRONMENT", "NON_PROD");
    vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "dev");
    logDevJiraCreateStage(draftId, "JIRA_CREATED");
    logDevJiraCreateStage(draftId, "SECRET");
    logDevJiraCreateStage("not-a-uuid", "JIRA_CREATED");
    expect(log).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith("DEV_JIRA_CREATE code=JIRA_CREATED draftSuffix=104e1341");
    vi.stubEnv("AWP_ENVIRONMENT", "PROD");
    logDevJiraCreateStage(draftId, "JIRA_CREATED");
    vi.stubEnv("AWP_ENVIRONMENT", "NON_PROD");
    vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "production");
    logDevJiraCreateStage(draftId, "JIRA_CREATED");
    expect(log).toHaveBeenCalledOnce();
    vi.unstubAllEnvs();
  });
  it("rejects local and incomplete environments", () => {
    expect(() =>
      createQaJiraCorporateWorkerSteps({
        source: { isInitialized: true },
        environment: { profile: "local" },
      } as never),
    ).toThrow("CORPORATE_JIRA_WORKER_REQUIRED");
  });

  it("limits dispatch and recovery to deployed projects and request creation", async () => {
    const claim = vi.spyOn(TypeOrmCommandDeliveryStore.prototype, "claim").mockResolvedValue([]);
    const recover = vi
      .spyOn(TypeOrmCommandDeliveryStore.prototype, "recoverExpired")
      .mockResolvedValue([]);
    const steps = createQaJiraCorporateWorkerSteps({
      source: { isInitialized: true },
      environment: {
        profile: "non-local",
        environmentScope: "NON_PROD",
        deployment: {
          workspaceId: "workspace",
          projectIds: ["project"],
        },
      },
      grants: [],
      factories: {},
      commands: {},
      createObservation: { read: vi.fn() },
    } as never);
    await steps.dispatcher.run();
    await steps.recovery.run();
    expect(claim).toHaveBeenCalledWith(
      expect.any(Date),
      expect.any(Date),
      20,
      ["operational-work-item"],
      { workspaceId: "workspace", projectIds: ["project"], operations: ["request.create"] },
    );
    expect(recover).toHaveBeenCalledWith(expect.any(Date), 50, {
      workspaceId: "workspace",
      projectIds: ["project"],
      operations: ["request.create"],
    });
  });
});
