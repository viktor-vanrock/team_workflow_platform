import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createJiraDialect,
  JiraHttpRequestCreatePort,
  JiraRequestCreateService,
  JiraRestClient,
  JiraTransportError,
} from "../../../packages/connector-jira/src/index.ts";
import { PersistentJiraRequestCreatePort } from "../../../packages/connector-jira-persistence-typeorm/src/request-create.persistence.ts";
import { TypeOrmCommandDeliveryStore } from "../../../packages/platform-persistence-typeorm/src/index.ts";
import {
  corporateJiraDeferredReason,
  createQaJiraCorporateWorkerSteps,
  logDevJiraCreateFailure,
  logDevJiraCreateStage,
  qaJiraExecutionLeaseMs,
  safeJiraErrorDetails,
} from "../../../packages/runtime-composition/src/jira/qa-corporate-worker-steps.ts";
import { NetworkRequestError } from "../../../packages/runtime-composition/src/pilot/network-policy.ts";

afterEach(() => vi.restoreAllMocks());

describe("corporate Jira worker steps", () => {
  it("extends the execution lease only when both dev flags are set", () => {
    expect(
      qaJiraExecutionLeaseMs({ AWP_ENVIRONMENT: "NON_PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" }),
    ).toBe(120_000);
    expect(qaJiraExecutionLeaseMs({ AWP_ENVIRONMENT: "NON_PROD" })).toBe(30_000);
    expect(qaJiraExecutionLeaseMs({ AWP_SUPERADMIN_ENVIRONMENT: "dev" })).toBe(30_000);
    expect(
      qaJiraExecutionLeaseMs({ AWP_ENVIRONMENT: "PROD", AWP_SUPERADMIN_ENVIRONMENT: "dev" }),
    ).toBe(30_000);
  });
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

  it("adds safe details to unknown deferred errors only in dev", async () => {
    vi.stubEnv("AWP_ENVIRONMENT", "NON_PROD");
    vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "dev");
    try {
      const command = { id: "command", workspaceId: "workspace", projectId: "project" };
      vi.spyOn(TypeOrmCommandDeliveryStore.prototype, "claim").mockResolvedValue([
        { outbox: {} } as never,
      ]);
      vi.spyOn(TypeOrmCommandDeliveryStore.prototype, "acknowledgeEnqueued").mockResolvedValue(
        command as never,
      );
      vi.spyOn(TypeOrmCommandDeliveryStore.prototype, "load").mockResolvedValue(command as never);
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "info").mockImplementation(() => {});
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
              throw new Error("CORPORATE_CONNECTOR_DENIED");
            },
          },
        },
        createObservation: { read: vi.fn() },
      } as never);
      await steps.dispatcher.run();
      await steps.commands.run();
      expect(log).toHaveBeenCalledWith(
        "CORPORATE_JIRA_COMMAND_DEFERRED reasonCode=OTHER_ERROR detail=CONNECTOR_BOUNDARY_DENIED errorClass=Error",
      );
      vi.stubEnv("AWP_ENVIRONMENT", "PROD");
      await steps.dispatcher.run();
      await steps.commands.run();
      expect(log).toHaveBeenLastCalledWith(
        "CORPORATE_JIRA_COMMAND_DEFERRED reasonCode=OTHER_ERROR",
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reports Jira creation before persistence even when recording fails", async () => {
    const onCreated = vi.fn();
    const onCreateIdReceived = vi.fn();
    const onCreateIdRecorded = vi.fn();
    const create = vi.fn().mockResolvedValue({ externalEntityId: "secret-jira-id" });
    const recordCreated = vi.fn().mockRejectedValue(new Error("failed"));
    const port = new PersistentJiraRequestCreatePort(
      { create } as never,
      { markInProgress: vi.fn(), recordCreated } as never,
      { effectId: "effect" } as never,
      { onCreated, onCreateIdReceived, onCreateIdRecorded },
    );
    await expect(port.create({ fields: {}, marker: "effect" })).rejects.toThrow("failed");
    expect(onCreated).toHaveBeenCalledOnce();
    expect(onCreated).toHaveBeenCalledWith();
    expect(onCreateIdReceived).toHaveBeenCalledOnce();
    expect(onCreateIdRecorded).not.toHaveBeenCalled();
    expect(onCreated.mock.invocationCallOrder[0]).toBeLessThan(
      recordCreated.mock.invocationCallOrder[0]!,
    );
  });
  it("logs received and durable-recorded IDs in order without exposing them", async () => {
    vi.stubEnv("AWP_ENVIRONMENT", "NON_PROD");
    vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "dev");
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    const draftId = "83c76017-8e71-442d-912c-4b29104e1341";
    const events: string[] = [];
    const port = new PersistentJiraRequestCreatePort(
      {
        create: vi.fn(async () => {
          events.push("create");
          return { externalEntityId: "secret-jira-id" };
        }),
      } as never,
      {
        markInProgress: vi.fn(),
        recordCreated: vi.fn(async () => {
          events.push("record");
        }),
      } as never,
      { effectId: "effect" } as never,
      {
        onCreateIdReceived: () => {
          events.push("received");
          logDevJiraCreateStage(draftId, "POST_ID_RECEIVED");
        },
        onCreateIdRecorded: () => {
          events.push("recorded");
          logDevJiraCreateStage(draftId, "POST_ID_RECORDED");
        },
      },
    );
    await port.create({ fields: {}, marker: "effect" });
    expect(events).toEqual(["create", "received", "record", "recorded"]);
    expect(log.mock.calls).toEqual([
      ["DEV_JIRA_CREATE code=POST_ID_RECEIVED draftSuffix=104e1341 leaseRemainingMs=unknown"],
      ["DEV_JIRA_CREATE code=POST_ID_RECORDED draftSuffix=104e1341 leaseRemainingMs=unknown"],
    ]);
    vi.unstubAllEnvs();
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
    const onCreateStart = vi.fn();
    const onCreateFailure = vi.fn();
    const onCreateIdReceived = vi.fn();
    const onCreateIdRecorded = vi.fn();
    const onScopeOrSubEffect = vi.fn();
    const port = new PersistentJiraRequestCreatePort(
      {
        create,
        assertScope: vi.fn(),
        observe: vi.fn().mockRejectedValue(new Error("read failed")),
      } as never,
      effects as never,
      { effectId: "effect" } as never,
      {
        ambiguousOnCreateFailure: true,
        onCreateStart,
        onCreateFailure,
        onScopeOrSubEffect,
        onCreateIdReceived,
        onCreateIdRecorded,
      },
    );
    await expect(port.create({ fields: {}, marker: "effect" })).rejects.toThrow("failed");
    expect(markCreateOutcomeUnknown).toHaveBeenCalledOnce();
    expect(onCreateIdReceived).not.toHaveBeenCalled();
    expect(onCreateIdRecorded).not.toHaveBeenCalled();
    expect(onCreateFailure).toHaveBeenCalledOnce();
    expect(onCreateFailure.mock.invocationCallOrder[0]).toBeLessThan(
      markCreateOutcomeUnknown.mock.invocationCallOrder[0]!,
    );
    await port.create({ fields: {}, marker: "effect" });
    await port.assertScope!("jira", "draft");
    expect(onScopeOrSubEffect).toHaveBeenCalledOnce();
    expect(onCreateStart).toHaveBeenCalledTimes(2);
    await expect(port.observe("jira")).rejects.toThrow("read failed");
    expect(markCreateOutcomeUnknown).toHaveBeenCalledOnce();
  });
  it("observes a create error before quarantine and ignores observer failures", async () => {
    const original = new Error("private create failure");
    const markCreateOutcomeUnknown = vi.fn().mockResolvedValue(undefined);
    const onCreateFailure = vi.fn(() => {
      throw new Error("diagnostic failed");
    });
    const port = new PersistentJiraRequestCreatePort(
      { create: vi.fn().mockRejectedValue(original) } as never,
      { markInProgress: vi.fn(), markCreateOutcomeUnknown } as never,
      { effectId: "effect" } as never,
      { ambiguousOnCreateFailure: true, onCreateFailure },
    );
    await expect(port.create({ fields: {}, marker: "effect" })).rejects.toBe(original);
    expect(onCreateFailure).toHaveBeenCalledWith(original);
    expect(markCreateOutcomeUnknown).toHaveBeenCalledOnce();
  });
  it("logs only bounded create failure stages and categories in dev", () => {
    vi.stubEnv("AWP_ENVIRONMENT", "NON_PROD");
    vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "dev");
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      logDevJiraCreateFailure("PRE_POST_CHECK", new NetworkRequestError("TIMEOUT"));
      logDevJiraCreateFailure("POST", new NetworkRequestError("NETWORK"));
      logDevJiraCreateFailure("POST", new JiraTransportError("private", 503));
      logDevJiraCreateFailure("POST_PARSE", new Error("private response id"));
      logDevJiraCreateFailure("POST_RECORD", new Error("private error id"));
      logDevJiraCreateFailure("SCOPE_OR_SUBEFFECT", new NetworkRequestError("POLICY"));
      logDevJiraCreateFailure("READ_BACK", new NetworkRequestError("FORMAT"));
      logDevJiraCreateFailure("OTHER", new Error("private error id"));
      logDevJiraCreateFailure("PRIVATE_STAGE" as never, new Error("private error id"));
      expect(log.mock.calls.map(([message]) => message)).toEqual(
        [
          "DEV_JIRA_CREATE code=CREATE_FAILED stage=PRE_POST_CHECK category=TIMEOUT detail=UNKNOWN errorClass=NetworkRequestError",
          "DEV_JIRA_CREATE code=CREATE_FAILED stage=POST category=NETWORK detail=UNKNOWN errorClass=NetworkRequestError",
          "DEV_JIRA_CREATE code=CREATE_FAILED stage=POST category=HTTP status=503 detail=UNKNOWN errorClass=JiraTransportError",
          "DEV_JIRA_CREATE code=CREATE_FAILED stage=POST_PARSE category=PARSE detail=UNKNOWN errorClass=Error",
          "DEV_JIRA_CREATE code=CREATE_FAILED stage=POST_RECORD category=OTHER detail=UNKNOWN errorClass=Error",
          "DEV_JIRA_CREATE code=CREATE_FAILED stage=SCOPE_OR_SUBEFFECT category=POLICY detail=NETWORK_POLICY_DENIED errorClass=NetworkRequestError",
          "DEV_JIRA_CREATE code=CREATE_FAILED stage=READ_BACK category=FORMAT detail=UNKNOWN errorClass=NetworkRequestError",
          "DEV_JIRA_CREATE code=CREATE_FAILED stage=OTHER category=OTHER detail=UNKNOWN errorClass=Error",
        ].map(
          (line) =>
            `${line} leaseRemainingMs=unknown responseReceived=false httpStatus=0 bodyBytes=0 elapsedMs=0 reauthAfterResponse=not_reached parsed=fail hasId=false`,
        ),
      );
      vi.stubEnv("AWP_ENVIRONMENT", "PROD");
      logDevJiraCreateFailure("POST", new NetworkRequestError("TIMEOUT"));
      expect(log).toHaveBeenCalledTimes(8);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("adds only a validated draft suffix to a create failure", () => {
    vi.stubEnv("AWP_ENVIRONMENT", "NON_PROD");
    vi.stubEnv("AWP_SUPERADMIN_ENVIRONMENT", "dev");
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    logDevJiraCreateFailure("POST", new Error("private"), "83c76017-8e71-442d-912c-4b29104e1341");
    expect(log.mock.calls[0]?.[0]).toContain("draftSuffix=104e1341");
    expect(log.mock.calls[0]?.[0]).not.toContain("83c76017");
    vi.unstubAllEnvs();
  });

  it("classifies only safe error details without exposing messages or identifiers", () => {
    expect(safeJiraErrorDetails(new Error("CORPORATE_CONNECTOR_DENIED"))).toBe(
      "detail=CONNECTOR_BOUNDARY_DENIED errorClass=Error",
    );
    expect(safeJiraErrorDetails(new Error("VAULT_REQUEST_FAILED"))).toBe(
      "detail=CREDENTIAL_UNAVAILABLE errorClass=Error",
    );
    expect(safeJiraErrorDetails(new NetworkRequestError("POLICY"))).toBe(
      "detail=NETWORK_POLICY_DENIED errorClass=NetworkRequestError",
    );
    expect(
      safeJiraErrorDetails(Object.assign(new Error("private"), { code: "CERT_HAS_EXPIRED" })),
    ).toBe("detail=TLS errorClass=Error");
    expect(safeJiraErrorDetails(new Error("CORPORATE_CONNECTOR_DENIED private-id"))).toBe(
      "detail=UNKNOWN errorClass=Error",
    );
    expect(safeJiraErrorDetails({ message: "VAULT_REQUEST_FAILED" })).toBe(
      "detail=UNKNOWN errorClass=OTHER",
    );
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
  it("confirms a DC 10 create from a minimal Jira response using the effect port", async () => {
    const ledger = { state: "NOT_STARTED", externalEntityId: "" };
    const effects = {
      beginLookup: vi.fn().mockResolvedValue({}),
      recordLookup: vi.fn(),
      markInProgress: vi.fn(() => {
        ledger.state = "EFFECT_IN_PROGRESS";
      }),
      recordCreated: vi.fn((_claim: unknown, id: string) => {
        ledger.externalEntityId = id;
      }),
      assertClaim: vi.fn(),
      confirm: vi.fn(() => {
        ledger.state = "CONFIRMED";
      }),
    };
    const requests: string[] = [];
    const transport = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      requests.push(`${init?.method ?? "GET"} ${path}`);
      if (path === "/rest/api/2/search") return Response.json({ issues: [], total: 0 });
      if (init?.method === "POST")
        return Response.json(
          { id: "10001", key: "QA-1", self: "http://localhost/rest/api/2/issue/10001" },
          { status: 201 },
        );
      return Response.json({
        id: "10001",
        key: "QA-1",
        fields: { summary: "QA", updated: "2026-01-01T00:00:00Z" },
      });
    });
    const delegate = new JiraHttpRequestCreatePort({
      client: new JiraRestClient({
        baseUrl: "http://localhost",
        environment: "LOCAL",
        allowedOrigins: ["http://localhost"],
        transport,
      }),
      dialect: createJiraDialect("jira-dc-10-v2"),
      projectId: "100",
      issueTypeId: "1",
      markerFieldId: "customfield_1",
    });
    const persistent = new PersistentJiraRequestCreatePort(
      delegate,
      effects as never,
      { effectId: "effect" } as never,
    );
    await expect(
      new JiraRequestCreateService(persistent).execute({
        effectMarker: "effect",
        fields: { summary: "QA" },
        subEffects: [],
      }),
    ).resolves.toMatchObject({ status: "CONFIRMED", externalEntityId: "10001" });
    expect(requests.filter((entry) => entry === "POST /rest/api/2/issue")).toHaveLength(1);
    expect(ledger).toEqual({ state: "CONFIRMED", externalEntityId: "10001" });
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
    expect(log).toHaveBeenCalledWith(
      "DEV_JIRA_CREATE code=JIRA_CREATED draftSuffix=104e1341 leaseRemainingMs=unknown",
    );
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
      { workspaceId: "workspace", projectIds: ["project"], operations: ["request.create"], mattermostCreateSource: "EXCLUDE", mattermostAssignSource: "EXCLUDE" },
    );
    expect(recover).toHaveBeenCalledWith(expect.any(Date), 50, {
      workspaceId: "workspace",
      projectIds: ["project"],
      operations: ["request.create"],
      mattermostCreateSource: "EXCLUDE",
      mattermostAssignSource: "EXCLUDE",
    });
  });
});
